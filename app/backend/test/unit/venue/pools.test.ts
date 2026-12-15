import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Caller } from '../../../src/iam/authentication.js';
import * as ledgerUser from '../../../src/iam/ledger-user.js';
import * as accounts from '../../../src/iam/store.js';
import * as packageManifest from '../../../src/venue/packages.js';
import { AccessDenied } from '../../../src/platform/errors.js';
import * as catalogue from '../../../src/venue/pools.js';
import { registerVenueRoutes } from '../../../src/venue/route.js';
import * as venueStore from '../../../src/venue/store.js';
import { createUnusedDatabase } from '../../database-fixture.js';
import { createActAs, createContract, createReadAs } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const operator: Caller = {
  account: {
    id: 'operator-account',
    issuer: 'https://auth.test',
    subject: 'operator',
    displayName: 'Operator',
    role: 'OPERATOR',
  },
  accessToken: 'verified-test-token',
};
const trader: Caller = {
  account: { ...operator.account, id: 'trader-account', subject: 'trader', role: 'TRADER' },
  accessToken: 'verified-trader-token',
};
const bitcoinPool = {
  poolId: 'bitcoin-pool',
  name: 'dCBTC/cUSDC',
  baseSymbol: 'dCBTC',
  quoteSymbol: 'cUSDC',
  baseDecimals: 8,
  quoteDecimals: 6,
  hasPoolAccess: true,
  spotPrice: '9007199254740993.0000000001',
  lpSymbol: 'lp:bitcoin-pool',
  lpAdmin: 'dvv',
  reserves: {
    baseReserve: '1',
    quoteReserve: '9007199254740993.0000000001',
    lpTokenSupply: '300.5',
    lockedSupply: '100',
  },
  paused: false,
};
const goldPool = {
  poolId: 'gold-pool',
  name: 'deXAU/cUSDC',
  baseSymbol: 'deXAU',
  quoteSymbol: 'cUSDC',
  baseDecimals: 3,
  quoteDecimals: 6,
  hasPoolAccess: false,
  spotPrice: '0.6666666667',
  lpSymbol: 'lp:gold-pool',
  lpAdmin: 'dvv',
  reserves: { baseReserve: '3', quoteReserve: '2', lpTokenSupply: '2.4494897427', lockedSupply: '2.4494897427' },
  paused: true,
};

const bitcoinState = createContract(venueTemplates.state.id, 'bitcoin-state', {
  dvv: 'dvv',
  poolCid: bitcoinPool.poolId,
  baseReserve: '1.0000000000',
  quoteReserve: '9007199254740993.0000000001',
  lpTokenSupply: '300.5000000000',
});
const goldState = createContract(venueTemplates.state.id, 'gold-state', {
  dvv: 'dvv',
  poolCid: goldPool.poolId,
  baseReserve: '3',
  quoteReserve: '2',
  lpTokenSupply: '2.4494897427',
});

afterEach(() => vi.restoreAllMocks());

/** Pauses the gold pool. */
const mockPausedPools = () => vi.spyOn(venueStore, 'loadPausedPoolIds').mockResolvedValue(new Set([goldPool.poolId]));

/** Serves the venue routes to the caller. The operator's delegation covers the bitcoin pool only. */
async function createVenueApp(caller: Caller) {
  const app = Fastify();
  const services = {
    db: createUnusedDatabase(),
    loadOperatorPools: vi
      .fn<catalogue.OperatorPools>()
      .mockResolvedValue({ outcome: 'delegated', pools: [bitcoinPool] }),
    listTraderPools: vi.fn<catalogue.TraderPools>().mockResolvedValue([bitcoinPool, goldPool]),
  };
  app.decorateRequest('caller', null);
  app.addHook('onRequest', (request, _reply, done) => {
    request.caller = caller;
    done();
  });
  registerVenueRoutes(app, services);
  await app.ready();
  return { app, services };
}

describe('pool catalogue route', () => {
  it.each([
    ['trader', trader, 'listTraderPools', 'loadOperatorPools', [bitcoinPool, goldPool]],
    ['operator', operator, 'loadOperatorPools', 'listTraderPools', [bitcoinPool]],
  ] as const)('uses the authorised catalogue for the %s', async (_label, caller, selected, other, expected) => {
    const { app, services } = await createVenueApp(caller);
    try {
      const response = await app.inject('/v1/pools');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(expected);
      expect(services[selected]).toHaveBeenCalledExactlyOnceWith(caller);
      expect(services[other]).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('pool pause routes', () => {
  const mockSavePoolPause = () =>
    vi.spyOn(venueStore, 'savePoolPause').mockImplementation((_db, pause) => Promise.resolve(pause));

  const postPoolAction = (app: FastifyInstance, action: string, poolId: string) =>
    app.inject({ method: 'POST', url: `/v1/admin/pools/${action}`, body: { poolId } });

  it.each([
    ['pauses a delegated pool', 'pause', bitcoinPool, true],
    ['resumes a pool, even one outside the delegation', 'resume', goldPool, false],
  ] as const)('%s', async (_label, action, { poolId }, paused) => {
    const savePoolPause = mockSavePoolPause();
    const { app, services } = await createVenueApp(operator);
    try {
      expect((await postPoolAction(app, action, poolId)).json()).toEqual({ poolId, paused });
      expect(savePoolPause).toHaveBeenCalledExactlyOnceWith(services.db, { poolId, paused });
    } finally {
      await app.close();
    }
  });

  it.each([
    ['404 to a pause of a pool outside the operator delegation', 'pause', goldPool, 404],
    ['403 to a resume by an account that is not the venue operator', 'resume', bitcoinPool, 403],
  ] as const)('answers %s and changes no pause', async (_label, action, { poolId }, status) => {
    const savePoolPause = mockSavePoolPause();
    const { app, services } = await createVenueApp(operator);
    if (status === 403) services.loadOperatorPools.mockRejectedValue(new AccessDenied());
    try {
      expect((await postPoolAction(app, action, poolId)).statusCode).toBe(status);
      expect(savePoolPause).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('operator pools', () => {
  /** Fakes the venue's contracts as the DVV shows them while the operator's delegation is in `state`. */
  function mockDelegation(state: 'active' | 'active without pools' | 'revoked' | 'handed over') {
    vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue('operator');
    mockPausedPools();
    const ledger = catalogue.operatorLedger;
    const rights = vi
      .spyOn(canton, 'listServiceUserRights')
      .mockResolvedValue([createActAs('operator'), createReadAs('operator'), createReadAs('dvv')]);
    const { delegation, pool, config } = venueTemplates;
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
    vi.spyOn(ledger, 'loadPrimaryParty').mockResolvedValue('operator');
    const venue = { dvv: 'dvv', venueOperator: 'operator' };
    const listContracts = vi.spyOn(ledger, 'listContracts').mockResolvedValue([
      createContract(delegation.id, 'other-delegation', { ...venue, dvv: 'other-dvv' }),
      ...(state === 'revoked'
        ? []
        : [
            createContract(delegation.id, 'delegation', {
              ...venue,
              venueOperator: state === 'handed over' ? 'successor' : 'operator',
            }),
          ]),
      createContract(pool.id, bitcoinPool.poolId, {
        dvv: 'dvv',
        baseToken: { instrument: { id: bitcoinPool.baseSymbol }, decimals: '8' },
        quoteToken: { instrument: { id: bitcoinPool.quoteSymbol }, decimals: '6' },
        lpToken: { instrument: { id: bitcoinPool.lpSymbol, admin: 'dvv' }, decimals: '10' },
        lockedSupply: '100.0000000000',
      }),
      createContract(pool.id, goldPool.poolId, {
        dvv: 'dvv',
        baseToken: { instrument: { id: goldPool.baseSymbol }, decimals: '3' },
        quoteToken: { instrument: { id: goldPool.quoteSymbol }, decimals: '6' },
        lpToken: { instrument: { id: goldPool.lpSymbol, admin: 'dvv' }, decimals: '10' },
        lockedSupply: '2.4494897427',
      }),
      createContract(config.id, 'other-config', {
        ...venue,
        venueOperator: 'other-operator',
        poolCid: goldPool.poolId,
      }),
      bitcoinState,
      goldState,
      ...(state === 'active without pools'
        ? []
        : [createContract(config.id, 'config', { ...venue, poolCid: bitcoinPool.poolId })]),
    ]);
    const db = createUnusedDatabase();
    return { rights, listContracts, list: () => catalogue.loadOperatorPools(db, operator) };
  }

  it.each([
    ['active', { outcome: 'delegated', pools: [bitcoinPool] }],
    ['active without pools', { outcome: 'delegated', pools: [] }],
    ['revoked', { outcome: 'not-delegated' }],
    ['handed over', { outcome: 'not-delegated' }],
  ] as const)('scopes eligible pools to the venue while delegation is %s', async (state, expected) => {
    const { listContracts, list } = mockDelegation(state);
    const { delegation, pool, config } = venueTemplates;
    expect(await list()).toEqual(expected);
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config, venueTemplates.state]);
  });

  it('lists a pool once when the operator holds two delegations', async () => {
    const { listContracts, list } = mockDelegation('active');
    const contracts = await catalogue.operatorLedger.listContracts('dvv', []);
    const second = createContract(venueTemplates.delegation.id, 'second', { dvv: 'dvv', venueOperator: 'operator' });
    listContracts.mockResolvedValueOnce([...contracts, second]);
    expect(await list()).toEqual({ outcome: 'delegated', pools: [bitcoinPool] });
  });

  it.each([
    ['no DVV', ['operator']],
    ['two DVVs', ['dvv', 'other-dvv']],
  ])('answers 503 without reading contracts when the operator can read as %s', async (_case, readers) => {
    const { rights, listContracts, list } = mockDelegation('active');
    rights.mockResolvedValueOnce([createActAs('operator'), ...readers.map(createReadAs)]);
    await expect(list()).rejects.toMatchObject({ status: 503 });
    expect(listContracts).not.toHaveBeenCalled();
  });
});

describe('trader pools', () => {
  const { pool, state, access } = venueTemplates;
  const pools = [
    createContract(pool.id, 'bitcoin-pool', {
      dvv: 'dvv',
      baseToken: { instrument: { id: 'dCBTC', admin: 'registry' }, decimals: '8' },
      quoteToken: { instrument: { id: 'cUSDC', admin: 'registry' }, decimals: '6' },
      lpToken: { instrument: { id: 'lp:bitcoin-pool', admin: 'dvv' }, decimals: '10' },
      lockedSupply: '100',
    }),
    createContract(pool.id, 'gold-pool', {
      dvv: 'dvv',
      baseToken: { instrument: { id: 'deXAU' }, decimals: '3' },
      quoteToken: { instrument: { id: 'cUSDC' }, decimals: '6' },
      lpToken: { instrument: { id: 'lp:gold-pool', admin: 'dvv' }, decimals: '10' },
      lockedSupply: '2.4494897427',
    }),
    createContract(pool.id, 'another-venue-pool', { dvv: 'another-dvv' }),
  ];
  const otherGrants = [
    createContract(access.id, 'other-trader', { dvv: 'dvv', trader: 'other-party', poolCid: 'gold-pool' }),
    createContract(access.id, 'other-venue', { dvv: 'another-dvv', trader: 'trader-party', poolCid: 'gold-pool' }),
    createContract(access.id, 'other-pool', { dvv: 'dvv', trader: 'trader-party', poolCid: 'other-pool' }),
  ];
  const activeGrant = createContract(access.id, 'active-grant', {
    dvv: 'dvv',
    trader: 'trader-party',
    poolCid: 'bitcoin-pool',
  });

  const otherVenueState = createContract(state.id, 'other-venue-state', { ...goldState.value, dvv: 'another-dvv' });
  const updatedBitcoinState = createContract(state.id, 'next-bitcoin-state', {
    ...bitcoinState.value,
    baseReserve: '300',
    quoteReserve: '0.0000000001',
  });
  const duplicateGoldState = createContract(state.id, 'duplicate-gold-state', goldState.value);

  function mockTraderCatalogue(traderParty: string | null) {
    const loadAccountParty = vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue(traderParty);
    mockPausedPools();
    const rights = vi
      .spyOn(canton, 'listServiceUserRights')
      .mockResolvedValue([createActAs('operator'), createReadAs('operator'), createReadAs('dvv')]);
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
    vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue('operator');
    const listContracts = vi.spyOn(catalogue.operatorLedger, 'listContracts');
    const findPartyReader = vi.spyOn(ledgerUser, 'findPartyReader').mockResolvedValue(undefined);
    return { loadAccountParty, rights, listContracts, findPartyReader };
  }

  it.each([
    [
      'active grant',
      'trader-party',
      [...pools, ...otherGrants, activeGrant, goldState, bitcoinState, otherVenueState],
      [bitcoinPool, goldPool],
    ],
    [
      'unrelated grants',
      'trader-party',
      [...pools, ...otherGrants, updatedBitcoinState, goldState, duplicateGoldState],
      [
        {
          ...bitcoinPool,
          hasPoolAccess: false,
          spotPrice: '0.0000000000003333333333',
          reserves: { ...bitcoinPool.reserves, baseReserve: '300', quoteReserve: '0.0000000001' },
        },
        { ...goldPool, spotPrice: null, reserves: null },
      ],
    ],
    [
      'no linked party',
      null,
      [...pools, goldState],
      [{ ...bitcoinPool, hasPoolAccess: false, spotPrice: null, reserves: null }, goldPool],
    ],
    ['empty venue', 'trader-party', [], []],
  ] as const)(
    'lists only the venue pools with the correct access for %s',
    async (_case, party, contracts, expected) => {
      const db = createUnusedDatabase();
      const { loadAccountParty, listContracts } = mockTraderCatalogue(party);
      listContracts.mockResolvedValueOnce([...contracts]);
      expect(await catalogue.listTraderPools(db, trader)).toEqual(expected);
      expect(listContracts).toHaveBeenCalledExactlyOnceWith(
        'dvv',
        party === null ? [pool, state] : [pool, state, access],
      );
      expect(loadAccountParty).toHaveBeenCalledExactlyOnceWith(db, trader.account.id);
    },
  );

  it('reads the grants as the trader’s party when the trader’s user can read as it', async () => {
    const { listContracts, findPartyReader } = mockTraderCatalogue('trader-party');
    const reader = { get: () => Promise.resolve({ offset: 9 }) } as unknown as canton.LedgerApi;
    findPartyReader.mockResolvedValue(reader);
    listContracts.mockResolvedValueOnce([...pools, goldState, bitcoinState]);
    // The party filter also returns the party's grants of other venues.
    const grants = vi.spyOn(canton, 'listActiveContracts').mockResolvedValue([activeGrant, ...otherGrants.slice(1, 2)]);
    expect(await catalogue.listTraderPools(createUnusedDatabase(), trader)).toEqual([bitcoinPool, goldPool]);
    expect(findPartyReader).toHaveBeenCalledExactlyOnceWith(trader, 'trader-party');
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [pool, state]);
    expect(grants).toHaveBeenCalledExactlyOnceWith(reader, 'trader-party', [access], 9);
  });

  it('reports an unavailable catalogue when the service loses operator rights', async () => {
    const { rights, listContracts } = mockTraderCatalogue('trader-party');
    rights.mockResolvedValueOnce([createReadAs('dvv')]);
    await expect(catalogue.listTraderPools(createUnusedDatabase(), trader)).rejects.toMatchObject({ status: 503 });
    expect(listContracts).not.toHaveBeenCalled();
  });
});

it('uses the one synchronizer the venue joined when none is configured, and keeps it', async () => {
  type Synchronizers = Awaited<ReturnType<typeof catalogue.operatorLedger.api.listConnectedSynchronizers>>;
  vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue('operator::1220');
  const list = vi
    .spyOn(catalogue.operatorLedger.api, 'listConnectedSynchronizers')
    .mockResolvedValueOnce([{ synchronizerId: 'first' }, { synchronizerId: 'second' }] as Synchronizers)
    .mockResolvedValue([{ synchronizerId: 'global-domain::1220' }] as Synchronizers);
  await expect(catalogue.loadSynchronizerId()).rejects.toMatchObject({ status: 503 });
  await expect(catalogue.loadSynchronizerId()).resolves.toBe('global-domain::1220');
  await expect(catalogue.loadSynchronizerId()).resolves.toBe('global-domain::1220');
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenLastCalledWith({ party: 'operator::1220' });
});
