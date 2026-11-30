import { createServer } from 'node:http';
import { getLogger } from '@logtape/logtape';
import { afterEach, expect, it, vi } from 'vitest';
import { exercise, Ledger } from '../../../src/canton/ledger.js';
import { ensureDexLedgerUser } from '../../../src/iam/ledger-user.js';
import { dexIdentityProviderId } from '../../../src/platform/config.js';

function ledger(userId: string, origin?: string) {
  return new Ledger(origin ?? 'http://ledger.test', {
    configUrl: new URL('/discovery', origin ?? 'http://auth.test'),
    userId,
    clientId: userId,
    clientSecret: 'local',
  });
}

function accessToken(sub: string) {
  const payload = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`;
}

const delegation = {
  id: 'package-id:VenueDelegation:VenueDelegation',
  query: '#canton-dex-ri:VenueDelegation:VenueDelegation',
};

afterEach(() => vi.restoreAllMocks());

it('keeps SDK credentials isolated, refreshes expired tokens, and preserves the snapshot and submission envelope', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const tokens: string[] = [];
  const submit = vi.fn<(identity: string, body: unknown) => Response>(() =>
    Response.json({ transaction: { updateId: 'committed' } }),
  );
  let pageMode: 'valid' | 'cursor' | 'offset' | 'package' = 'valid';
  const contract = (id: string) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          templateId: pageMode === 'package' ? 'other-package:VenueDelegation:VenueDelegation' : delegation.id,
          contractId: id,
          createArgument: { dvv: 'dvv', venueOperator: 'operator' },
          createdEventBlob: `blob-${id}`,
        },
      },
    },
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/discovery') return Response.json({ token_endpoint: 'http://auth.test/token' });
    if (url.pathname === '/token') {
      const authorization = request.headers.get('authorization') ?? '';
      const identity = Buffer.from(authorization.slice('Basic '.length), 'base64').toString().split(':')[0] ?? '';
      tokens.push(identity);
      return Response.json({ access_token: accessToken(identity), expires_in: 60 });
    }
    const token = (request.headers.get('authorization') ?? '').slice('Bearer '.length);
    const identity = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sub: string })
      .sub;
    if (url.pathname === '/v2/version') return Response.json({ version: '3.7.3' });
    if (url.pathname === '/v2/authenticated-user')
      return Response.json({ user: { id: identity, primaryParty: `${identity}-party` } });
    if (url.pathname === '/v2/state/connected-synchronizers')
      return Response.json({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
    if (url.pathname === '/v2/state/ledger-end') return Response.json({ offset: 123 });
    if (url.pathname === '/v2/state/active-contracts-page') {
      const body = (await request.json()) as Record<string, unknown>;
      expect(identity).toBe('operator');
      expect(body).toMatchObject({
        activeAtOffset: 123,
        eventFormat: {
          filtersByParty: {
            dvv: {
              cumulative: [
                {
                  identifierFilter: {
                    TemplateFilter: {
                      value: {
                        templateId: delegation.query,
                        includeCreatedEventBlob: true,
                      },
                    },
                  },
                },
              ],
            },
          },
          verbose: true,
        },
      });
      return Response.json({
        activeAtOffset: pageMode === 'offset' ? 124 : 123,
        activeContracts: [contract(body.pageToken ? 'second' : 'first')],
        nextPageToken: pageMode === 'cursor' || !body.pageToken ? 'page-2' : null,
      });
    }
    if (url.pathname === '/v2/commands/submit-and-wait-for-transaction') return submit(identity, await request.json());
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  });
  const client = ledger('operator');
  const other = ledger('provisioner');
  expect(await Promise.all([client.primaryParty(), other.primaryParty()])).toEqual([
    'operator-party',
    'provisioner-party',
  ]);
  await Promise.all([client.primaryParty(), other.primaryParty()]);
  expect(tokens.sort()).toEqual(['operator', 'provisioner']);
  now += 61_000;
  await client.primaryParty();
  expect(tokens).toEqual(['operator', 'provisioner', 'operator']);
  expect(getLogger(['core', 'wallet-auth', 'client-credentials-service']).isEnabledFor('info')).toBe(false);
  expect(await client.contracts('dvv', [delegation])).toEqual(
    ['first', 'second'].map((id) => ({
      contractId: id,
      templateId: delegation.id,
      value: { dvv: 'dvv', venueOperator: 'operator' },
      createdEventBlob: `blob-${id}`,
    })),
  );
  pageMode = 'cursor';
  await expect(client.contracts('dvv', [delegation])).rejects.toThrow('repeated');
  pageMode = 'offset';
  await expect(client.contracts('dvv', [delegation])).rejects.toThrow('snapshot');
  pageMode = 'package';
  await expect(client.contracts('dvv', [delegation])).rejects.toThrow('does not match the configured package IDs');
  const command = exercise(delegation, 'disclosed', 'VenueDelegation_GrantPoolAccess', {
    configCid: 'config',
    trader: 'trader',
  });
  const disclosure = { contractId: 'disclosed', templateId: delegation.id, createdEventBlob: 'blob' };
  await expect(
    client.submit(['operator'], ['dvv'], [command], {
      commandId: 'stable-command',
      deduplicationOffset: 123,
      disclosedContracts: [disclosure],
    }),
  ).resolves.toEqual({ updateId: 'committed' });
  expect(submit).toHaveBeenCalledExactlyOnceWith('operator', {
    commands: {
      userId: 'operator',
      commandId: 'stable-command',
      actAs: ['operator'],
      readAs: ['dvv'],
      commands: [command],
      disclosedContracts: [disclosure],
      deduplicationPeriod: { DeduplicationOffset: { value: 123 } },
    },
  });
});

it('checks the participant’s authenticated user before the first command and after a token refresh', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let userId = 'someone-else';
  const token = vi.fn(() => ({ access_token: accessToken('operator'), expires_in: 60 }));
  const authenticate = vi.fn(() => ({ user: { id: userId } }));
  const submit = vi.fn(() => ({ transaction: { updateId: 'ok' } }));
  const routes: Record<string, () => object> = {
    '/discovery': () => ({ token_endpoint: 'http://auth.test/token' }),
    '/token': token,
    '/v2/version': () => ({ version: '3.7.3' }),
    '/v2/authenticated-user': authenticate,
    '/v2/commands/submit-and-wait-for-transaction': submit,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    const respond = routes[path];
    if (!respond) throw new Error(`Unexpected Ledger request: ${path}`);
    return Promise.resolve(Response.json(respond()));
  });
  const client = ledger('operator');
  const mismatch = 'The participant authenticated a different Ledger user';
  await Promise.all([
    expect(client.submit(['party'], [], [])).rejects.toThrow(mismatch),
    expect(client.sdk()).rejects.toThrow(mismatch),
  ]);
  expect(token).toHaveBeenCalledOnce();
  expect(authenticate).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  userId = 'operator';
  await client.submit(['party'], [], []);
  now += 61_000;
  userId = 'different-user';
  await Promise.all([
    expect(client.submit(['party'], [], [])).rejects.toThrow(mismatch),
    expect(client.sdk()).rejects.toThrow(mismatch),
  ]);
  expect(token).toHaveBeenCalledTimes(2);
  expect(authenticate).toHaveBeenCalledTimes(3);
  expect(submit).toHaveBeenCalledOnce();
});

it('aborts stalled authentication and ledger response bodies at the HTTP deadline', async () => {
  const schedule = globalThis.setTimeout;
  const timeout = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args: unknown[]) =>
      schedule(callback, delay === 60_000 ? 50 : delay, ...args),
    );
  let stalled = '/token';
  let closed = Promise.withResolvers<undefined>();
  let origin = '';
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    if (request.url === stalled) {
      response.on('close', () => {
        closed.resolve(undefined);
      });
      response.write('{');
      return;
    }
    const body =
      request.url === '/discovery'
        ? { token_endpoint: `${origin}/token` }
        : request.url === '/token'
          ? { access_token: accessToken('operator') }
          : { version: '3.7.3' };
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
    origin = `http://127.0.0.1:${String(address.port)}`;
    for (const path of ['/token', '/v2/authenticated-user']) {
      stalled = path;
      closed = Promise.withResolvers<undefined>();
      const client = ledger('operator', origin);
      await expect(client.primaryParty()).rejects.toMatchObject({
        cause: { message: 'Participant HTTP request timed out' },
      });
      await closed.promise;
    }
    expect(timeout.mock.calls.filter(([, delay]) => delay === 60_000).length).toBeGreaterThanOrEqual(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});

it('creates users in the DEX identity provider and checks existing users before granting rights', async () => {
  const { provider, api } = ledger('provisioner');
  const user = { id: 'trader', identityProviderId: dexIdentityProviderId };
  const provisioner = { ...user, id: 'provisioner' };
  const adminRights = [{ kind: { IdentityProviderAdmin: { value: {} } } }];
  const exists = Object.assign(new Error('User exists'), { code: 'USER_ALREADY_EXISTS' });
  const request = vi.spyOn(provider, 'request');

  request.mockResolvedValueOnce({ user });
  await ensureDexLedgerUser(api, user.id);
  expect(request.mock.lastCall?.[0].params).toEqual({
    requestMethod: 'post',
    resource: '/v2/users',
    body: { user, rights: [] },
  });

  request.mockRejectedValueOnce(exists).mockResolvedValueOnce({ user });
  await ensureDexLedgerUser(api, user.id);
  expect(request.mock.lastCall?.[0].params).toEqual({
    requestMethod: 'get',
    resource: '/v2/users/{user-id}',
    path: { 'user-id': user.id },
    query: { 'identity-provider-id': dexIdentityProviderId },
  });

  request.mockResolvedValueOnce({ user: provisioner });
  await ensureDexLedgerUser(api, provisioner.id, { rights: adminRights });
  expect(request.mock.lastCall?.[0].params).toMatchObject({ body: { user: provisioner, rights: adminRights } });
  request.mockRejectedValueOnce(exists).mockResolvedValueOnce({ user: provisioner }).mockResolvedValueOnce({});
  await ensureDexLedgerUser(api, provisioner.id, { rights: adminRights });
  expect(request.mock.lastCall?.[0].params).toEqual({
    requestMethod: 'post',
    resource: '/v2/users/{user-id}/rights',
    path: { 'user-id': provisioner.id },
    body: { userId: provisioner.id, identityProviderId: dexIdentityProviderId, rights: adminRights },
  });

  for (const [account, options] of [
    [user, undefined],
    [provisioner, { rights: adminRights }],
  ] as const) {
    request.mockRejectedValueOnce(exists).mockResolvedValueOnce({ user: { ...account, isDeactivated: true } });
    await expect(ensureDexLedgerUser(api, account.id, options)).rejects.toThrow('active DEX identity');
    expect(request.mock.lastCall?.[0].params.requestMethod).toBe('get');
  }
});
