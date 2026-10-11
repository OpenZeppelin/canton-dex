import { randomUUID } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import { registerAuthentication, requireCaller } from '../../../src/iam/authentication.js';
import { createServer } from '../../../src/platform/server.js';

describe('account authentication', () => {
  it('keeps the validated caller JWT for the request and takes the role from the account', async () => {
    const account: Account = {
      id: randomUUID(),
      issuer: 'https://identity.test',
      subject: 'david-user',
      displayName: 'David',
      role: 'TRADER',
    };
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' };
    const now = Math.floor(Date.now() / 1_000);
    const token = await new SignJWT({ name: account.displayName, roles: ['OPERATOR'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(account.issuer)
      .setSubject(account.subject)
      .setAudience(['backend'])
      .setIssuedAt(now - 10)
      .setExpirationTime(now + 120)
      .sign(privateKey);
    const app = createServer();
    let authenticatedAccount = account;
    let currentOperator = true;
    registerAuthentication(app, {
      issuer: account.issuer,
      keys: createLocalJWKSet({ keys: [jwk] }),
      authenticate: (issuer, subject, name) => {
        expect(issuer).toBe(account.issuer);
        expect(subject).toBe(account.subject);
        expect(name).toBe(account.displayName);
        return Promise.resolve(authenticatedAccount);
      },
      isCurrentOperator: () => Promise.resolve(currentOperator),
    });
    let seen: ReturnType<typeof requireCaller> | undefined;
    app.get('/v1/me', (request, reply) => {
      seen = requireCaller(request);
      return reply.send({});
    });
    app.get('/v1/admin/onboardings', (_request, reply) => reply.send({}));
    app.get('/v1/governance', (_request, reply) => reply.send({}));
    app.get('/v1/governance/pool-proposals', (_request, reply) => reply.send([]));
    app.get('/v1/pool-access', (_request, reply) => reply.send([]));
    app.post('/v1/pools/:poolId/access-requests', (_request, reply) => reply.send({}));
    app.get('/v1/admin/pool-access-requests', (_request, reply) => reply.send([]));
    app.post('/v1/admin/pool-access-requests/:id/decision', (_request, reply) => reply.send({}));
    app.get('/v1/pools/:poolId/market', (_request, reply) => reply.send({}));
    app.get('/v1/pools/:poolId/market/history', (_request, reply) => reply.send({ items: [] }));
    app.get('/v1/pools/:poolId/market/sparkline', (_request, reply) => reply.send({ items: [] }));
    app.get('/v1/pools/:poolId/market/preview', (_request, reply) => reply.send({}));
    app.get('/v1/pools/:poolId/market/private', (_request, reply) => reply.send({}));

    const authorization = `Bearer ${token}`;
    const marketRoutes = [
      { method: 'GET', url: '/v1/pools/pool/market' },
      { method: 'GET', url: '/v1/pools/pool/market/history?limit=20' },
      { method: 'GET', url: '/v1/pools/pool/market/sparkline' },
      { method: 'GET', url: '/v1/pools/pool/market/preview' },
    ] as const;
    for (const route of marketRoutes) {
      expect((await app.inject(route)).statusCode).toBe(401);
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(200);
    }
    expect(
      (await app.inject({ method: 'GET', url: '/v1/pools/pool/market/private', headers: { authorization } }))
        .statusCode,
    ).toBe(403);
    const accessRoutes = [
      { method: 'GET', url: '/v1/pool-access' },
      { method: 'POST', url: '/v1/pools/pool/access-requests' },
    ] as const;
    const reviewRoutes = [
      { method: 'GET', url: '/v1/admin/pool-access-requests' },
      { method: 'POST', url: '/v1/admin/pool-access-requests/request/decision' },
    ] as const;
    for (const route of [...accessRoutes, ...reviewRoutes]) expect((await app.inject(route)).statusCode).toBe(401);
    for (const route of accessRoutes)
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(200);
    for (const route of reviewRoutes) {
      const response = await app.inject({ ...route, headers: { authorization } });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        status: 403,
        title: 'Forbidden',
        detail: 'This account cannot perform that operation',
      });
    }
    const proposalReview = await app.inject({
      method: 'GET',
      url: '/v1/governance/pool-proposals',
      headers: { authorization },
    });
    expect(proposalReview.statusCode).toBe(403);
    expect(proposalReview.json()).toEqual({
      status: 403,
      title: 'Forbidden',
      code: 'DVV_REQUIRED',
      detail: 'Only the DVV may review pool proposals',
    });
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization } })).statusCode).toBe(200);
    expect(seen?.account).toBe(account);
    expect(seen?.accessToken).toBe(token);
    // Database roles are authoritative: the token's OPERATOR claim grants nothing.
    expect(
      (await app.inject({ method: 'GET', url: '/v1/admin/onboardings', headers: { authorization } })).statusCode,
    ).toBe(403);
    // The account object excludes the bearer token.
    expect(JSON.stringify(seen?.account)).not.toContain(token);
    expect((await app.inject({ method: 'GET', url: '/v1/governance', headers: { authorization } })).statusCode).toBe(
      403,
    );
    authenticatedAccount = { ...account, role: 'OPERATOR' };
    for (const route of accessRoutes)
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(403);
    for (const route of reviewRoutes)
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/governance/pool-proposals', headers: { authorization } }))
        .statusCode,
    ).toBe(403);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/admin/onboardings', headers: { authorization } })).statusCode,
    ).toBe(200);
    currentOperator = false;
    for (const route of marketRoutes)
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(200);
    for (const route of [...reviewRoutes, { method: 'GET', url: '/v1/admin/onboardings' }] as const) {
      const response = await app.inject({ ...route, headers: { authorization } });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        status: 403,
        title: 'Forbidden',
        code: 'ACTIVE_OPERATOR_REQUIRED',
        detail: 'This account is not an active pool operator',
      });
    }
    expect((await app.inject({ method: 'GET', url: '/v1/governance', headers: { authorization } })).statusCode).toBe(
      200,
    );
    authenticatedAccount = { ...account, role: 'DVV' };
    for (const route of marketRoutes)
      expect((await app.inject({ ...route, headers: { authorization } })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/governance/pool-proposals', headers: { authorization } }))
        .statusCode,
    ).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/governance', headers: { authorization } })).statusCode).toBe(
      200,
    );
    expect(
      (await app.inject({ method: 'GET', url: '/v1/admin/onboardings', headers: { authorization } })).statusCode,
    ).toBe(403);
    await app.close();
  });
});
