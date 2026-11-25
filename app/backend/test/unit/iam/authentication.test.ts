import Fastify, { type FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import { registerAuthentication, requireCaller, type AuthenticationOptions } from '../../../src/iam/authentication.js';

const issuer = 'https://identity.test';
const apps: FastifyInstance[] = [];
let keys: AuthenticationOptions['keys'];
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'test-key', alg: 'RS256' }] });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function token(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ iss: issuer, aud: 'backend', sub: 'trader', exp: now + 120, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).sign(privateKey);
}

const trader = (validatedIssuer: string, subject: string, displayName = subject): Account =>
  ({ id: subject, issuer: validatedIssuer, subject, displayName, role: 'TRADER' });

function me(app: FastifyInstance, accessToken: string) {
  return app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${accessToken}` } });
}

function setup(overrides: Partial<AuthenticationOptions> = {}) {
  const authenticate = vi.fn((validatedIssuer: string, subject: string, name: string | undefined) =>
    Promise.resolve(trader(validatedIssuer, subject, name)));
  const app = Fastify();
  apps.push(app);
  registerAuthentication(app, { issuer, keys, authenticate, ...overrides });
  app.get('/v1/ledger/version', () => ({ version: 'test' }));
  app.get('/v1/me', (request) => requireCaller(request));
  return { app, authenticate };
}

describe('account authentication', () => {
  it('keeps ledger version public and requires a verified token for account routes', async () => {
    const { app, authenticate } = setup();
    expect((await app.inject('/v1/ledger/version')).statusCode).toBe(200);
    expect((await app.inject('/v1/me')).statusCode).toBe(401);
    expect((await app.inject({ url: '/v1/ledger/version', headers: { authorization: 'Bearer invalid' } })).statusCode)
      .toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it.each([
    { iss: 'https://another-issuer.test' },
    { aud: 'another-api' },
    { sub: undefined },
    { sub: 42 },
    { sub: '  ' },
    { exp: undefined },
    { exp: 0 },
  ])('rejects invalid identity claims %j before creating an account', async (claims) => {
    const { app, authenticate } = setup();
    expect((await me(app, await token(claims))).statusCode).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('keeps each token with its caller during overlapping requests', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { app } = setup({
      authenticate: async (validatedIssuer, subject) => {
        if (subject === 'first') await pending;
        else release();
        return trader(validatedIssuer, subject);
      },
    });
    const tokens = await Promise.all([token({ sub: 'first' }), token({ sub: 'second' })]);
    const responses = await Promise.all(tokens.map((accessToken) => me(app, accessToken)));
    responses.forEach((response, index) => {
      expect(response.statusCode).toBe(200);
      expect(response.json<{ accessToken: string }>().accessToken).toBe(tokens[index]);
      expect(response.json<{ account: Account }>().account.subject).toBe(index === 0 ? 'first' : 'second');
    });
  });

  it('reports a key-source failure as a server failure', async () => {
    const { app, authenticate } = setup({ keys: () => Promise.reject(new Error('Key source unavailable')) });
    expect((await me(app, await token())).statusCode).toBe(500);
    expect(authenticate).not.toHaveBeenCalled();
  });
});
