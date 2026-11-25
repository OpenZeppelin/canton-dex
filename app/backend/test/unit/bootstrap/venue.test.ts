import { createServer } from 'node:http';
import { getLogger } from '@logtape/logtape';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureOperatorUser, ensureParty, VenueBootstrap } from '../../../src/bootstrap/venue.js';
import { create, Ledger, type Contract, type Template } from '../../../src/canton/ledger.js';
import type { Packages } from '../../../src/canton/packages.js';
import { ensureDexLedgerUser } from '../../../src/canton/users.js';
import { dexIdentityProviderId } from '../../../src/platform/config.js';

const ledger = () => new Ledger('http://ledger.test', {
  configUrl: new URL('http://auth.test/discovery'), userId: 'bootstrap', clientId: 'bootstrap', clientSecret: 'local',
});
type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
function mockProvider(client: Ledger, respond: (request: ProviderRequest) => unknown) {
  const request = vi.fn<(request: ProviderRequest) => Promise<unknown>>((request) => {
    if (request.params.resource === '/v2/authenticated-user') return Promise.resolve({ user: { id: client.identity.userId } });
    if (request.params.resource === '/v2/state/connected-synchronizers') return Promise.resolve({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
    return Promise.resolve().then(() => respond(request));
  });
  vi.spyOn(client.provider, 'request').mockImplementation(request);
  return request;
}
const template = (name: string): Template => ({ id: `package:${name}`, query: `#package:${name}` });
const intent = { deadline: '2026-11-24T15:30:00.000Z', beginOffset: 123 };
const p: Packages = {
  dexId: 'dex', registryId: 'registry', factory: template('factory'), delegation: template('delegation'),
  rules: template('rules'), pool: template('pool'), config: template('config'), proposal: template('proposal'),
  access: template('access'), attestation: template('attestation'),
  holding: template('holding'), transfer: template('transfer'), allocation: template('allocation'),
  transferInterface: template('transferInterface'), allocationFactory: template('allocationFactory'),
  allocationInterface: template('allocationInterface'),
};
const actors = { operator: 'operator', dvv: 'dvv', registrar: 'issuer' };
const readRights = ['operator', 'dvv'].map((party) => ({ kind: { CanReadAs: { value: { party } } } }));
const operatorRights = [readRights[1], { kind: { CanActAs: { value: { party: 'operator' } } } }];
const venueContract = (contractId: string, templateId: string, venueOperator: string, dvv = actors.dvv): Contract => ({
  contractId, templateId, createdEventBlob: 'blob', value: { dvv, venueOperator },
});
const demoPool: Contract = {
  contractId: 'pool', templateId: p.pool.id, createdEventBlob: 'blob',
  value: { dvv: actors.dvv, lpToken: { instrument: { id: 'lp:demo-pool' } } },
};
afterEach(() => vi.restoreAllMocks());

describe('venue bootstrap', () => {
  it('keeps SDK credentials isolated, refreshes expired tokens, and preserves the snapshot and submission envelope', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const tokens: string[] = [];
    const requests: { identity: string; path: string; body: Record<string, unknown> }[] = [];
    let pageMode: 'valid' | 'cursor' | 'offset' | 'package' = 'valid';
    const contract = (id: string) => ({ contractEntry: { JsActiveContract: { createdEvent: {
      templateId: pageMode === 'package' ? 'old-package:factory' : p.factory.id, contractId: id,
      createArgument: { dvv: 'dvv', venueOperator: 'operator' }, createdEventBlob: `blob-${id}`,
    } } } });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === '/discovery') return Response.json({ token_endpoint: 'http://auth.test/token' });
      if (url.pathname === '/token') {
        const authorization = request.headers.get('authorization') ?? '';
        const identity = Buffer.from(authorization.slice('Basic '.length), 'base64').toString().split(':')[0] ?? '';
        tokens.push(identity);
        const payload = Buffer.from(JSON.stringify({ sub: identity, exp: Math.floor(now / 1_000) + 60 })).toString('base64url');
        return Response.json({ access_token: `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`, expires_in: 60 });
      }
      const token = (request.headers.get('authorization') ?? '').slice('Bearer '.length);
      const identity = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sub: string }).sub;
      const body = request.method === 'POST' ? await request.json() as Record<string, unknown> : {};
      requests.push({ identity, path: url.pathname, body });
      if (url.pathname === '/v2/version') return Response.json({ version: '3.7.3' });
      if (url.pathname === '/v2/authenticated-user') return Response.json({ user: { id: identity } });
      if (url.pathname === '/v2/state/connected-synchronizers') return Response.json({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
      if (url.pathname.startsWith('/v2/users/')) {
        expect(url.pathname).toBe(`/v2/users/${identity}`);
        return Response.json({ user: { primaryParty: `${identity}-party` } });
      }
      if (url.pathname === '/v2/state/ledger-end') return Response.json({ offset: 123 });
      if (url.pathname === '/v2/state/active-contracts-page') {
        expect(identity).toBe('bootstrap');
        expect(body).toMatchObject({ activeAtOffset: 123, eventFormat: {
          filtersByParty: { dvv: { cumulative: [{ identifierFilter: { TemplateFilter: { value: {
            templateId: p.factory.query, includeCreatedEventBlob: true,
          } } } }] } }, verbose: true,
        } });
        return Response.json({
          activeAtOffset: pageMode === 'offset' ? 124 : 123,
          activeContracts: [contract(body.pageToken ? 'second' : 'first')],
          nextPageToken: pageMode === 'cursor' || !body.pageToken ? 'page-2' : null,
        });
      }
      if (url.pathname === '/v2/commands/submit-and-wait-for-transaction') return Response.json({ transaction: { updateId: 'committed' } });
      throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
    });
    const client = ledger();
    const other = new Ledger('http://ledger.test', { ...client.identity, userId: 'operator', clientId: 'operator' });
    expect(await Promise.all([client.primaryParty(), other.primaryParty()])).toEqual(['bootstrap-party', 'operator-party']);
    await Promise.all([client.primaryParty(), other.primaryParty()]);
    expect(tokens.sort()).toEqual(['bootstrap', 'operator']);
    now += 61_000;
    await client.primaryParty();
    expect(tokens).toEqual(['bootstrap', 'operator', 'bootstrap']);
    expect(getLogger(['core', 'wallet-auth', 'client-credentials-service']).isEnabledFor('info')).toBe(false);
    expect(await client.contracts('dvv', [p.factory])).toEqual(['first', 'second'].map((id) => ({
      contractId: id, templateId: p.factory.id, value: { dvv: 'dvv', venueOperator: 'operator' }, createdEventBlob: `blob-${id}`,
    })));
    pageMode = 'cursor';
    await expect(client.contracts('dvv', [p.factory])).rejects.toThrow('repeated');
    pageMode = 'offset';
    await expect(client.contracts('dvv', [p.factory])).rejects.toThrow('snapshot');
    pageMode = 'package';
    await expect(client.contracts('dvv', [p.factory])).rejects.toThrow('README#recreate-the-demo');
    const command = create(p.factory, { dvv: 'dvv', venueOperator: 'operator' });
    const disclosure = { contractId: 'disclosed', templateId: p.factory.id, createdEventBlob: 'blob' };
    await expect(client.submit(['dvv'], ['operator'], [command], {
      commandId: 'stable-command', deduplicationOffset: 123, disclosedContracts: [disclosure],
    })).resolves.toEqual({ updateId: 'committed' });
    expect(requests.filter((request) => request.path.includes('/commands/'))).toEqual([{
      identity: 'bootstrap', path: '/v2/commands/submit-and-wait-for-transaction', body: { commands: {
        userId: 'bootstrap', commandId: 'stable-command', actAs: ['dvv'], readAs: ['operator'], commands: [command],
        disclosedContracts: [disclosure], deduplicationPeriod: { DeduplicationOffset: { value: 123 } },
      } },
    }]);
  });

  it('aborts stalled authentication and ledger response bodies at the HTTP deadline', async () => {
    const schedule = globalThis.setTimeout;
    const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args: unknown[]) =>
      schedule(callback, delay === 60_000 ? 50 : delay, ...args));
    let stalled = '/token';
    let closed = Promise.withResolvers<undefined>();
    let origin = '';
    const server = createServer((request, response) => {
      request.resume();
      response.setHeader('content-type', 'application/json');
      if (request.url === stalled) {
        response.on('close', () => { closed.resolve(undefined); });
        response.write('{');
        return;
      }
      const payload = Buffer.from(JSON.stringify({ sub: 'bootstrap', exp: Math.floor(Date.now() / 1_000) + 60 })).toString('base64url');
      const body = request.url === '/discovery' ? { token_endpoint: `${origin}/token` }
        : request.url === '/token' ? { access_token: `eyJhbGciOiJIUzI1NiJ9.${payload}.signature` }
          : { version: '3.7.3' };
      response.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
      origin = `http://127.0.0.1:${String(address.port)}`;
      for (const path of ['/token', '/v2/users/bootstrap']) {
        stalled = path;
        closed = Promise.withResolvers<undefined>();
        const client = new Ledger(origin, { ...ledger().identity, configUrl: new URL(`${origin}/discovery`) });
        await expect(client.primaryParty()).rejects.toThrow();
        await closed.promise;
      }
      expect(timeout.mock.calls.filter(([, delay]) => delay === 60_000).length).toBeGreaterThanOrEqual(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
    }
  });

  it('allocates and reuses the exact local party without implicit user rights', async () => {
    const client = ledger();
    let allocated = false;
    const request = mockProvider(client, ({ params }) => {
      if (params.resource === '/v2/parties/participant-id') return { participantId: 'participant::local' };
      if (params.resource === '/v2/parties/{party}') return { partyDetails: allocated ? [{ party: 'venue::local', isLocal: true }] : [] };
      if (params.resource === '/v2/parties' && params.requestMethod === 'post') {
        expect(params.body).toMatchObject({ partyIdHint: 'venue', userId: '' });
        allocated = true;
        return { partyDetails: { party: 'venue::local', isLocal: true } };
      }
      throw new Error(`Unexpected request: ${params.resource}`);
    });
    expect(await ensureParty(client, 'venue')).toBe('venue::local');
    expect(await ensureParty(client, 'venue')).toBe('venue::local');
    expect(request.mock.calls.filter(([call]) => call.params.requestMethod !== 'get')).toHaveLength(1);
  });

  it.each(['party', 'privileges'] as const)('rejects an existing operator user with mismatched %s', async (mismatch) => {
    const client = ledger();
    const request = mockProvider(client, ({ params }) => {
      if (params.resource === '/v2/users/{user-id}') return { user: { id: 'operator-user', primaryParty: mismatch === 'party' ? 'someone-else' : 'operator' } };
      if (params.resource === '/v2/users/{user-id}/rights') return { rights: [{ kind: { ParticipantAdmin: { value: {} } } }] };
      throw new Error(`Unexpected request: ${params.resource}`);
    });
    await expect(ensureOperatorUser(client, 'operator-user', 'operator', 'dvv')).rejects.toThrow(mismatch === 'party' ? 'does not match' : 'unexpected');
    expect(request.mock.calls.every(([call]) => call.params.requestMethod === 'get')).toBe(true);
  });

  it('creates the API service with operator signing and DVV read access', async () => {
    const client = ledger();
    const request = mockProvider(client, ({ params }) => {
      if (params.resource === '/v2/users/{user-id}') throw Object.assign(new Error('User not found'), { code: 'USER_NOT_FOUND' });
      if (params.resource === '/v2/users') return { user: { id: 'operator-user', primaryParty: 'operator' } };
      if (params.resource === '/v2/users/{user-id}/rights') return { rights: operatorRights };
      throw new Error(`Unexpected request: ${params.resource}`);
    });
    await ensureOperatorUser(client, 'operator-user', 'operator', 'dvv');
    expect(request.mock.calls.filter(([call]) => call.params.requestMethod !== 'get')).toEqual([[{
      method: 'ledgerApi', params: { requestMethod: 'post', resource: '/v2/users', body: {
        user: { id: 'operator-user', primaryParty: 'operator', identityProviderId: '', isDeactivated: false },
        rights: operatorRights,
      } },
    }]]);
  });

  it('grants the existing read-only operator authority to issue credentials', async () => {
    const client = ledger();
    const request = mockProvider(client, ({ params }) => {
      if (params.resource === '/v2/users/{user-id}') return { user: { id: 'operator-user', primaryParty: 'operator' } };
      if (params.requestMethod === 'get') return { rights: readRights };
      return {};
    });
    await ensureOperatorUser(client, 'operator-user', 'operator', 'dvv');
    const writes = request.mock.calls.filter(([call]) => call.params.requestMethod !== 'get').map(([call]) => call.params);
    expect(writes).toEqual([{
      requestMethod: 'post', resource: '/v2/users/{user-id}/rights', path: { 'user-id': 'operator-user' }, body: {
        identityProviderId: '', userId: 'operator-user', rights: operatorRights,
      },
    }]);
  });

  const factory = (operator: string) => venueContract('factory', p.factory.id, operator);
  it('scopes the provisioning service and reuses only an active trader in the DEX identity provider', async () => {
    const client = ledger();
    let deactivated = false;
    const adminRight = { kind: { IdentityProviderAdmin: { value: {} } } };
    let provisionerExists = false;
    const request = mockProvider(client, ({ params }) => {
      if (params.resource === '/v2/users' && params.requestMethod === 'post') {
        if (params.body.user.id === 'trader' || provisionerExists) {
          throw Object.assign(new Error('User exists'), { code: 'USER_ALREADY_EXISTS' });
        }
        provisionerExists = true;
        return { user: params.body.user };
      }
      if (params.resource === '/v2/users/{user-id}') {
        return { user: { id: params.path['user-id'], identityProviderId: dexIdentityProviderId, isDeactivated: deactivated } };
      }
      return {};
    });
    await ensureDexLedgerUser(client.provider, 'provisioner', [adminRight]);
    await ensureDexLedgerUser(client.provider, 'trader');
    expect(request.mock.calls.map(([{ params }]) => 'body' in params ? params.body : params)).toEqual([
      { user: { id: 'provisioner', identityProviderId: dexIdentityProviderId }, rights: [adminRight] },
      { user: { id: 'trader', identityProviderId: dexIdentityProviderId }, rights: [] },
      { requestMethod: 'get', resource: '/v2/users/{user-id}', path: { 'user-id': 'trader' },
        query: { 'identity-provider-id': dexIdentityProviderId } },
    ]);
    await ensureDexLedgerUser(client.provider, 'provisioner', [adminRight]);
    expect(request.mock.calls.at(-1)?.[0].params).toEqual({
      requestMethod: 'post', resource: '/v2/users/{user-id}/rights', path: { 'user-id': 'provisioner' },
      body: { userId: 'provisioner', identityProviderId: dexIdentityProviderId, rights: [adminRight] },
    });
    deactivated = true;
    await expect(ensureDexLedgerUser(client.provider, 'trader')).rejects.toThrow('active DEX identity');
    await expect(ensureDexLedgerUser(client.provider, 'provisioner', [adminRight])).rejects.toThrow('active DEX identity');
    expect(request.mock.calls.at(-1)?.[0].params.requestMethod).toBe('get');
  });
  const delegation = (operator: string) => venueContract('delegation', p.delegation.id, operator);
  const otherVenue = [
    venueContract('other-factory', p.factory.id, actors.dvv, 'other-dvv'),
    venueContract('other-delegation', p.delegation.id, actors.dvv, 'other-dvv'),
  ];
  it.each([
    ['reuses the venue and funded pool on restart', [factory('operator'), delegation('operator'), demoPool], 'pool'],
    ['does not restore a delegation revoked after pool creation', [factory('operator'), demoPool], null],
    ['allows startup after operator handover without replacing authority or seeding another pool',
      [factory('successor'), delegation('successor')], null],
  ])('%s without submitting ledger commands', async (_case, contracts: Contract[], expected) => {
    const client = ledger();
    vi.spyOn(client, 'contracts').mockImplementation((_owner, templates) => Promise.resolve(
      [...otherVenue, ...contracts].filter((contract) => templates.some((selected) => selected.id === contract.templateId))));
    const submit = vi.spyOn(client, 'submit');
    await expect(new VenueBootstrap(client, p, actors, intent).initialize('demo-pool')).resolves.toBe(expected);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-11-24T15:30:00Z', 'PoolProposal_Accept'],
    ['2026-11-24T15:10:00Z', 'PoolProposal_Reject'],
  ])('reviews only the matching funded proposal for deadline %s', async (deadline, choice) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-24T15:20:00Z'));
    const client = ledger();
    const { operator, dvv, registrar } = actors;
    const contract = (type: Template, contractId: string, value: Contract['value']): Contract =>
      ({ templateId: type.id, contractId, createdEventBlob: 'blob', value });
    const rule = (admin: string) => contract(p.rules, admin, {
      config: { admin, maxTTL: { microseconds: '86400000000' }, lockGrace: { microseconds: '3600000000' } },
    });
    const token = (id: string) => ({ decimals: '6', instrument: { admin: registrar, id } });
    const factories = (id: string) => ({ allocationFactory: id, settlementFactory: id });
    const settings = { dvv, poolId: 'demo-pool', baseToken: token('BASE'), quoteToken: token('QUOTE'),
      feeBps: '30.0000000000', factories: { base: factories(registrar), quote: factories(registrar), lp: factories(dvv) } };
    const amount = '1000.0000000000';
    const seed = { provider: operator, baseAllocation: 'BASE', quoteAllocation: 'QUOTE',
      terms: { baseAmount: amount, quoteAmount: amount, settlementDeadline: deadline } };
    const proposal = { venueOperator: operator, factoryCid: 'factory', settings, seed };
    const settlement = { cid: 'factory', executors: [dvv], meta: { values: {} },
      id: `seed:demo-pool:10000000000000:10000000000000:${String(Date.parse(deadline) * 1_000)}` };
    const allocation = (symbol: string) => contract(p.allocation, symbol, { state: { settlement, allocation: {
      admin: registrar, authorizer: { owner: operator, provider: null, id: '' }, transferLegSides: [], settlementDeadline: deadline,
      nextIterationFunding: { [symbol]: amount }, committed: true, meta: { values: {} },
    } } });
    const contracts = [factory(operator), delegation(operator), allocation('BASE'), allocation('QUOTE'),
      contract(p.proposal, 'mine', proposal),
      contract(p.proposal, 'other-operator', { ...proposal, venueOperator: 'other' }),
      contract(p.proposal, 'other-factory', { ...proposal, factoryCid: 'previous' }),
      contract(p.proposal, 'other-fee', { ...proposal, settings: { ...settings, feeBps: '30.0000000001' } }),
      contract(p.proposal, 'other-allocation', { ...proposal, seed: { ...seed, quoteAllocation: 'previous' } }),
    ];
    vi.spyOn(client, 'contracts').mockImplementation((party, templates) => Promise.resolve(
      [...contracts, rule(party)].filter((c) => templates.some((t) => t.id === c.templateId))));
    const submit = vi.spyOn(client, 'submit').mockRejectedValue(new Error('participant unavailable'));
    await expect(new VenueBootstrap(client, p, actors, intent).initialize('demo-pool')).rejects.toThrow('participant unavailable');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[2]).toMatchObject([{ ExerciseCommand: { contractId: 'mine', choice } }]);
  });

  it('reuses the command and original deduplication offset after a response is lost before the commit is visible', async () => {
    const client = ledger();
    vi.spyOn(client, 'contracts').mockResolvedValue(otherVenue);
    const submit = vi.spyOn(client, 'submit').mockRejectedValue(new Error('connection lost'));
    await expect(new VenueBootstrap(client, p, actors, intent).initialize('demo-pool')).rejects.toThrow('connection lost');
    await expect(new VenueBootstrap(client, p, actors, intent).initialize('demo-pool')).rejects.toThrow('connection lost');
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(submit.mock.calls[0]?.[3]?.commandId).toMatch(/^[0-9a-f]{64}$/);
    expect(submit.mock.calls[0]?.[3]?.deduplicationOffset).toBe(123);
  });
});
