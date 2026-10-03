import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureClientSecret, KeycloakFixtures } from '../../../src/bootstrap/keycloak.js';

const ADMIN_TOKEN_PATH = '/realms/master/protocol/openid-connect/token';
const REALM_PATH = '/admin/realms/Dex';
const CLIENT_PATH = '/admin/realms/AppProvider/clients';
const CLIENT_ID = 'fixture-id';
const CLIENT_DETAIL_PATH = `${CLIENT_PATH}/${CLIENT_ID}`;

describe('development Keycloak preparation', () => {
  let keycloak: KeycloakFixtures;
  let registrationAllowed: boolean;
  let expiresIn: unknown;
  let tokenStatus: number;
  let realmStatus: number;
  let tokenCalls: number;
  let now: number;
  const requests: { method: string; path: string; authorization: string | null; body: unknown }[] = [];

  beforeEach(() => {
    registrationAllowed = true;
    expiresIn = 30;
    tokenStatus = 200;
    realmStatus = 200;
    tokenCalls = 0;
    now = 1_000_000;
    requests.length = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, options) => {
        await Promise.resolve();
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = options?.method ?? 'GET';
        const parsed: unknown = typeof options?.body === 'string' ? JSON.parse(options.body) : undefined;
        requests.push({
          method,
          path: url.pathname,
          authorization: new Headers(options?.headers).get('authorization'),
          body: parsed,
        });
        if (url.pathname === ADMIN_TOKEN_PATH) {
          tokenCalls++;
          return Response.json(
            { access_token: `token-${String(tokenCalls)}`, expires_in: expiresIn },
            { status: tokenStatus },
          );
        }
        if (url.pathname === REALM_PATH && method === 'GET') {
          return Response.json({ realm: 'Dex', registrationAllowed, retained: 'setting' }, { status: realmStatus });
        }
        if (url.pathname === REALM_PATH && method === 'PUT') return new Response(null, { status: 204 });
        if (url.pathname === CLIENT_PATH)
          return Response.json([{ id: CLIENT_ID, clientId: 'dex-fixture-operator', secret: 'redacted' }]);
        if (url.pathname === CLIENT_DETAIL_PATH && method === 'PUT') return new Response(null, { status: 204 });
        if (url.pathname === `${CLIENT_DETAIL_PATH}/service-account-user`) return Response.json({ id: 'service-user' });
        throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
      }),
    );
    keycloak = new KeycloakFixtures(new URL('http://keycloak.test'), 'admin', 'fixture-password');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shares a token refresh among concurrent calls and omits an already-enabled realm update', async () => {
    await Promise.all([keycloak.enableRegistration(), keycloak.enableRegistration(), keycloak.enableRegistration()]);
    expect(tokenCalls).toBe(1);
    expect(requests.filter((request) => request.path === REALM_PATH)).toHaveLength(3);
    expect(requests.filter((request) => request.method === 'PUT')).toEqual([]);
    expect(requests.filter((request) => request.path === REALM_PATH).map((request) => request.authorization)).toEqual(
      Array<string>(3).fill('Bearer token-1'),
    );
  });

  it('refreshes before expiration, sharing each refresh and keeping the token in memory only', async () => {
    await keycloak.enableRegistration();
    now += 9_000;
    await keycloak.enableRegistration();
    expect(tokenCalls).toBe(1);
    now += 2_000;
    await Promise.all([keycloak.enableRegistration(), keycloak.enableRegistration()]);
    expect(tokenCalls).toBe(2);
    expect(requests.filter((request) => request.path === REALM_PATH).map((request) => request.authorization)).toEqual([
      'Bearer token-1',
      'Bearer token-1',
      'Bearer token-2',
      'Bearer token-2',
    ]);
  });

  it('enables registration with one token and preserves existing realm settings', async () => {
    registrationAllowed = false;
    await keycloak.enableRegistration();
    expect(tokenCalls).toBe(1);
    expect(requests.find((request) => request.method === 'PUT')?.body).toEqual({
      realm: 'Dex',
      registrationAllowed: true,
      retained: 'setting',
    });
  });

  it('keeps synchronizing the actual client secret even when a client already exists', async () => {
    const identity = await keycloak.ledgerIdentity('operator');
    expect(identity).toEqual({
      userId: 'service-user',
      clientId: 'dex-fixture-operator',
      clientSecret: fixtureClientSecret('operator'),
    });
    expect(requests.find((request) => request.method === 'PUT')?.body).toMatchObject({
      secret: fixtureClientSecret('operator'),
      publicClient: false,
      serviceAccountsEnabled: true,
    });
    expect(tokenCalls).toBe(1);
  });

  it('does not replay an unauthorized admin mutation and refreshes only on a subsequent call', async () => {
    realmStatus = 401;
    await expect(keycloak.enableRegistration()).rejects.toThrow('HTTP 401');
    expect(requests.filter((request) => request.path === REALM_PATH)).toHaveLength(1);
    realmStatus = 200;
    await keycloak.enableRegistration();
    expect(tokenCalls).toBe(2);
  });

  it('fails invalid lifetime responses rather than caching a token indefinitely', async () => {
    expiresIn = '30';
    await expect(keycloak.enableRegistration()).rejects.toThrow('no valid access token lifetime');
    expiresIn = 30;
    await keycloak.enableRegistration();
    expect(tokenCalls).toBe(2);
  });

  it('lets a failed shared refresh fail its callers and does not retry until asked again', async () => {
    tokenStatus = 503;
    const results = await Promise.allSettled([keycloak.enableRegistration(), keycloak.enableRegistration()]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(tokenCalls).toBe(1);
    expect(requests.filter((request) => request.path === REALM_PATH)).toEqual([]);
    tokenStatus = 200;
    await keycloak.enableRegistration();
    expect(tokenCalls).toBe(2);
  });
});
