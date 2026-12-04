import Fastify, { type FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  registerAuthentication,
  requireCaller,
  type Account,
  type AuthenticationOptions,
} from '../../../src/iam/authentication.js';

const issuer = 'https://identity.test';
const apps: FastifyInstance[] = [];
let keys: AuthenticationOptions['keys'];
let privateKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256' }] });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function createToken(claims: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({ iss: issuer, aud: 'backend', sub: 'trader', exp: now + 120, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .sign(privateKey);
}

const createTrader = (validatedIssuer: string, subject: string, displayName = subject): Account => ({
  id: subject,
  issuer: validatedIssuer,
  subject,
  displayName,
  role: 'TRADER',
});

function requestProfile(app: FastifyInstance, accessToken: string) {
  return app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${accessToken}` } });
}

function setup(overrides: Partial<AuthenticationOptions> = {}) {
  const findOrCreateAccount = vi.fn((validatedIssuer: string, subject: string, name: string | undefined) =>
    Promise.resolve(createTrader(validatedIssuer, subject, name)),
  );
  const app = Fastify();
  apps.push(app);
  registerAuthentication(app, { issuer, keys, findOrCreateAccount, ...overrides });
  app.get('/v1/me', { config: { access: 'authenticated' } }, (request) => requireCaller(request));
  return { app, findOrCreateAccount };
}

describe('account authentication', () => {
  it('requires a verified token for account routes', async () => {
    const { app, findOrCreateAccount } = setup();
    expect((await app.inject('/v1/me')).statusCode).toBe(401);
    expect((await requestProfile(app, 'invalid')).statusCode).toBe(401);
    expect(findOrCreateAccount).not.toHaveBeenCalled();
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
    const { app, findOrCreateAccount } = setup();
    expect((await requestProfile(app, await createToken(claims))).statusCode).toBe(401);
    expect(findOrCreateAccount).not.toHaveBeenCalled();
  });

  it('keeps each token with its caller during overlapping requests', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app } = setup({
      findOrCreateAccount: async (validatedIssuer, subject) => {
        if (subject === 'first') await pending;
        else release();
        return createTrader(validatedIssuer, subject);
      },
    });
    const tokens = await Promise.all([createToken({ sub: 'first' }), createToken({ sub: 'second' })]);
    const responses = await Promise.all(tokens.map((accessToken) => requestProfile(app, accessToken)));
    expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(responses.map((response) => response.json<{ accessToken: string }>().accessToken)).toEqual(tokens);
    expect(responses.map((response) => response.json<{ account: Account }>().account.subject)).toEqual([
      'first',
      'second',
    ]);
  });

  it('reports a key-source failure as a server failure', async () => {
    const { app, findOrCreateAccount } = setup({ keys: () => Promise.reject(new Error('Key source unavailable')) });
    expect((await requestProfile(app, await createToken())).statusCode).toBe(500);
    expect(findOrCreateAccount).not.toHaveBeenCalled();
  });
});
