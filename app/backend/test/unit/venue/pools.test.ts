import { randomUUID } from 'node:crypto';
import {
  createAllocationWithdrawalExercise,
  EMPTY_EXTRA_ARGS,
  type PoolProposal,
  type PoolProposalOptions,
  type PoolProposalReview,
  type PoolProposalTerms,
  type PublishedProposalStatus,
} from '@canton-dex/shared';
import { AllocationV2 } from '@canton-network/core-token-standard-v2';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs, requireObject } from '../../../src/canton/helpers.js';
import * as canton from '../../../src/canton/ledger.js';
import * as faucet from '../../../src/faucet/packages.js';
import type { Caller } from '../../../src/iam/authentication.js';
import * as ledgerUser from '../../../src/iam/ledger-user.js';
import * as accounts from '../../../src/iam/store.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as platformConfig from '../../../src/platform/config.js';
import { AccessDenied, HttpError } from '../../../src/platform/errors.js';
import * as authority from '../../../src/venue/pool-authority.js';
import * as catalogue from '../../../src/venue/pools.js';
import { minDeadlineMs, toLpSymbol, toPoolAccountId, toPoolPairKey } from '../../../src/venue/helpers.js';
import { loadProposalVenue, reviewWindowMs, verifyPoolAvailable } from '../../../src/venue/proposal-ledger.js';
import { reconcilePoolProposals } from '../../../src/venue/proposal-reconciliation.js';
import { registerVenueRoutes } from '../../../src/venue/route.js';
import * as seed from '../../../src/venue/seed.js';
import * as venueStore from '../../../src/venue/store.js';
import { createUnusedDatabase } from '../../database-fixture.js';
import { mockDepositReader } from '../../deposit-fixture.js';
import { createActAs, createCantonError, createContract, createReadAs } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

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
  baseAdmin: 'registry',
  quoteAdmin: 'registry',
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
  baseAdmin: 'gold-registry',
  quoteAdmin: 'registry',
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
        baseToken: { instrument: { id: bitcoinPool.baseSymbol, admin: bitcoinPool.baseAdmin }, decimals: '8' },
        quoteToken: { instrument: { id: bitcoinPool.quoteSymbol, admin: bitcoinPool.quoteAdmin }, decimals: '6' },
        lpToken: { instrument: { id: bitcoinPool.lpSymbol, admin: 'dvv' }, decimals: '10' },
        lockedSupply: '100.0000000000',
      }),
      createContract(pool.id, goldPool.poolId, {
        dvv: 'dvv',
        baseToken: { instrument: { id: goldPool.baseSymbol, admin: goldPool.baseAdmin }, decimals: '3' },
        quoteToken: { instrument: { id: goldPool.quoteSymbol, admin: goldPool.quoteAdmin }, decimals: '6' },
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
      baseToken: { instrument: { id: 'deXAU', admin: 'gold-registry' }, decimals: '3' },
      quoteToken: { instrument: { id: 'cUSDC', admin: 'registry' }, decimals: '6' },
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

describe('pool proposals', () => {
  const { delegation, factory, pool, config, proposal } = venueTemplates;
  const tokenRules = { id: 'registry:TokenRules', query: '#registry:TokenRules' };
  const parties = { dvv: 'dvv', venueOperator: 'operator' };
  const proposalOrigin = { factoryCid: 'factory', venueOperator: parties.venueOperator };
  const base = { admin: 'dvv', id: 'SILVER', decimals: 6, amount: '0.000001' };
  const quote = { ...base, id: 'GOLD' };

  const createPoolToken = (id: string, decimals = '6') => ({ instrument: { admin: 'dvv', id }, decimals });
  const settings = {
    dvv: 'dvv',
    poolId: 'other',
    baseToken: createPoolToken(quote.id),
    quoteToken: createPoolToken(base.id),
  };
  function createPoolValue(id: string) {
    return {
      ...parties,
      baseToken: createPoolToken(id),
      quoteToken: createPoolToken('USD'),
      lpToken: createPoolToken(toLpSymbol(id), '10'),
      account: { id: toPoolAccountId(id) },
    };
  }
  const otherPool = { ...createPoolValue('other'), venueOperator: 'other' };
  const silverPool = createContract(pool.id, base.id, createPoolValue(base.id));

  function mockProposalVenue(...extra: readonly canton.Contract[]) {
    const maxTTL = { microseconds: '86400000000' };
    const instruments = new Map([
      [base.id, base.decimals],
      ['USD', 6],
      [quote.id, quote.decimals],
    ]);
    vi.spyOn(platformConfig, 'reserveInstruments', 'get').mockReturnValue(instruments);
    const contracts = [
      createContract(delegation.id, 'delegation', parties),
      createContract(factory.id, 'factory', parties),
      createContract(tokenRules.id, 'rules', { config: { admin: 'dvv', maxTTL } }),
      ...extra,
    ];
    mockDepositReader();
    vi.spyOn(packageManifest, 'loadRegistryPackages').mockResolvedValue({ rules: tokenRules });
    const listContracts = vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValue(contracts);
    return { instruments, contracts, listContracts, maxTTL };
  }

  async function verifyPair(...contracts: readonly canton.Contract[]) {
    mockProposalVenue(...contracts);
    const venue = await loadProposalVenue('operator', 'dvv');
    verifyPoolAvailable(venue, 'new', { base, quote });
  }

  it('offers configured reserves without the LP instruments of existing and proposed pools', async () => {
    const { listContracts, instruments } = mockProposalVenue(
      silverPool,
      createContract(proposal.id, 'pending', { ...proposalOrigin, settings }),
    );
    instruments.set('lp:SILVER', 10).set('lp:other', 10);
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const { options } = await loadProposalVenue('operator', 'dvv');
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, factory, pool, proposal, tokenRules]);
    expect(options.settlementDeadline).toBe('1970-01-01T23:59:00.000Z');
    expect(options.reviewUntilMs).toBe(86_235_000);
    expect(options.tokens).toEqual([
      { admin: 'dvv', id: base.id, decimals: 6 },
      { admin: 'dvv', id: 'USD', decimals: 6 },
      { admin: 'dvv', id: quote.id, decimals: 6 },
    ]);
  });

  it.each([
    ['delegation', createContract(delegation.id, 'second', parties), 403],
    ['factory', createContract(factory.id, 'second', parties), 409],
    ['registry', createContract(tokenRules.id, 'second', { config: { admin: 'dvv' } }), 409],
  ] as const)('rejects an ambiguous %s', async (_, contract, status) => {
    mockProposalVenue(contract);
    await expect(loadProposalVenue('operator', 'dvv')).rejects.toMatchObject({ status });
  });

  it('rejects a new LP instrument that is a configured reserve without a pool', async () => {
    const { instruments } = mockProposalVenue();
    instruments.set('lp:new', 6);
    const venue = await loadProposalVenue('operator', 'dvv');
    expect(() => {
      verifyPoolAvailable(venue, 'new', { base, quote });
    }).toThrow(expect.objectContaining({ status: 409 }));
  });

  it.each(['operator', 'other'])(
    'excludes only the reserve with conflicting precision under %s',
    async (venueOperator) => {
      mockProposalVenue(
        createContract(pool.id, 'other', { ...otherPool, venueOperator, baseToken: createPoolToken(base.id, '8') }),
      );
      const { options } = await loadProposalVenue('operator', 'dvv');
      expect(options.tokens.map(({ id }) => id)).toEqual(['USD', quote.id]);
    },
  );

  it.each([
    ['a day under a longer maximum TTL', '172800000000', reviewWindowMs],
    ['the maximum TTL less the ledger time tolerance', '86400000000', 86_400_000 - ledgerTimeToleranceMs],
  ])('gives the DVV %s to accept', async (_label, microseconds, windowMs) => {
    const { maxTTL } = mockProposalVenue();
    maxTTL.microseconds = microseconds;
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const { options } = await loadProposalVenue('operator', 'dvv');
    expect(options).toMatchObject({
      settlementDeadline: new Date(windowMs).toISOString(),
      reviewUntilMs: windowMs - minDeadlineMs,
    });
  });

  it('requires enough time to review under the registry maximum TTL', async () => {
    const { maxTTL } = mockProposalVenue();
    maxTTL.microseconds = '120000000';
    await expect(loadProposalVenue('operator', 'dvv')).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['a reversed pool under another operator', createContract(pool.id, 'other', { ...otherPool, ...settings })],
    ['a reserve account', createContract(pool.id, 'other', { ...otherPool, account: { id: 'pool:new' } })],
    ['an LP instrument', createContract(pool.id, 'other', { ...otherPool, lpToken: createPoolToken('lp:new') })],
    [
      'a reserve using the new LP instrument',
      createContract(pool.id, 'other', { ...otherPool, baseToken: createPoolToken('lp:new') }),
    ],
    ['a reversed proposal', createContract(proposal.id, 'pending', { ...proposalOrigin, settings })],
    [
      'an active proposal past its seed deadline',
      createContract(proposal.id, 'expired', {
        ...proposalOrigin,
        settings,
        seed: { terms: { settlementDeadline: '2000-01-01T00:00:00.000Z' } },
      }),
    ],
    [
      'a proposed reserve using the new LP instrument',
      createContract(proposal.id, 'pending', {
        ...proposalOrigin,
        settings: { ...settings, quoteToken: createPoolToken('lp:new') },
      }),
    ],
    [
      'a proposed ID',
      createContract(proposal.id, 'pending', { ...proposalOrigin, settings: { ...otherPool, poolId: 'new' } }),
    ],
  ] as const)('rejects a collision with %s', async (_, contract) => {
    await expect(verifyPair(contract)).rejects.toMatchObject({ status: 409 });
  });

  it('distinguishes venues and instruments with the same symbol but different admins', async () => {
    await verifyPair(
      createContract(proposal.id, 'pending', { ...proposalOrigin, settings: { ...settings, dvv: 'other' } }),
      createContract(pool.id, 'other', {
        ...otherPool,
        ...settings,
        baseToken: { instrument: { ...quote, admin: 'other' } },
      }),
    );
  });

  it.each([
    ['another operator', { ...proposalOrigin, venueOperator: 'other' }],
    ['a previous factory', { ...proposalOrigin, factoryCid: 'old' }],
  ])('ignores proposals from %s when checking the pair and eligible tokens', async (_, origin) => {
    const { instruments } = mockProposalVenue(
      createContract(proposal.id, 'pending', { ...origin, settings }, [origin.venueOperator]),
    );
    const lpId = toLpSymbol(settings.poolId);
    instruments.set(lpId, 6);
    const venue = await loadProposalVenue('operator', 'dvv');
    verifyPoolAvailable(venue, 'new', { base, quote });
    expect(venue.options.tokens.map(({ id }) => id)).toContain(lpId);
  });

  const route = '/v1/admin/pool-proposals';
  function createProposalTerms({ tokens, reviewUntilMs, ...venue }: PoolProposalOptions) {
    expect(reviewUntilMs).toBeGreaterThan(Date.now());
    expect(tokens).toContainEqual({ admin: 'dvv', id: base.id, decimals: 6 });
    return { ...venue, base, quote, feeBps: 30 };
  }

  const createAmounts = (a: string, b: string) => ({ base: { ...base, amount: a }, quote: { ...quote, amount: b } });
  const registry = { allocationFactory: 'other', settlementFactory: 'other' };
  it.each<[string, Partial<PoolProposalTerms>, number, ...canton.Contract[]]>([
    ['a first pool without a faucet', {}, 200],
    [
      'a new reserve alongside a pool using another registry',
      {},
      200,
      silverPool,
      createContract(config.id, 'config', {
        ...parties,
        poolCid: base.id,
        factories: { base: registry, quote: registry, lp: registry },
      }),
    ],
    [
      'an unlisted reserve used in a pool',
      { quote: { ...quote, id: 'other' } },
      400,
      createContract(pool.id, 'other', otherPool),
    ],
    ['a different operator', { operator: 'other' }, 403],
    ['another DVV', { dvv: 'other' }, 403],
    ['another factory', { factoryCid: 'other' }, 409],
    ['another registry', { registryCid: 'other' }, 409],
    ['a foreign instrument', { base: { ...base, admin: 'other' } }, 400],
    ['one instrument twice', { quote: base }, 400],
    ['a zero seed amount', { base: { ...base, amount: '0' } }, 400],
    ['excess precision', { quote: { ...quote, amount: '2.5000001' } }, 400],
    ['a changed precision', { base: { ...base, decimals: 10 } }, 400],
    ['an oversized seed amount', { base: { ...base, amount: '100000000000000' } }, 400],
    ['an oversized product', createAmounts('1000000000', '1000000000'), 400],
    ['a product rounding up to the limit', createAmounts('999999999.999999', '1000000000.000001'), 400],
    ['a fractional fee', { feeBps: 1.1 }, 400],
    ['a fee of 100%', { feeBps: 10000 }, 400],
    ['an expired deadline', { settlementDeadline: '2000-01-01T00:00:00.000Z' }, 409],
    ['a distant deadline', { settlementDeadline: '2100-01-01T00:00:00.000Z' }, 409],
    ['a listed pair', { quote: { ...quote, id: 'USD' } }, 409, silverPool],
  ])('reviews %s', async (_label, change, status, ...contracts) => {
    mockProposalVenue(...contracts);
    const loadFaucet = vi.spyOn(faucet, 'loadFaucetPackages').mockResolvedValue(null);
    vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue('operator');
    const { app } = await createVenueApp(operator);
    try {
      const response = await app.inject(`${route}/options`);
      expect(response.statusCode).toBe(200);
      const payload = { ...createProposalTerms(response.json<PoolProposalOptions>()), ...change };
      const result = await app.inject({ method: 'POST', url: `${route}/${randomUUID()}/review`, payload });
      expect(result.statusCode).toBe(status);
      expect(loadFaucet).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  describe.skipIf(!hasDatabase)('operator proposals', () => {
    const app = useOnboardingApp();
    let terms: PoolProposalTerms;
    const reviewProposal = (id: string, changes: Partial<PoolProposalTerms> = {}) =>
      app.request('operator', 'POST', `${route}/${id}/review`, { ...terms, ...changes });
    const authorizeProposal = (id: string, changes: Partial<PoolProposalTerms> = {}, subject = 'operator') =>
      app.request(subject, 'PUT', `${route}/${id}/authorization`, { ...terms, ...changes });
    const listProposals = async () => (await app.request('operator', 'GET', route)).json<PoolProposal[]>();

    beforeAll(async () => {
      mockProposalVenue();
      const response = await app.request('operator', 'GET', route + '/options');
      terms = createProposalTerms(response.json<PoolProposalOptions>());
    });

    beforeEach(async () => {
      mockProposalVenue();
      await app.db.deleteFrom('pool_proposals').execute();
    });

    it('reviews either order without writing a proposal or submitting a command', async () => {
      const requestId = randomUUID();
      const submit = vi.spyOn(catalogue.operatorLedger, 'submit').mockRejectedValue(new Error('Unexpected submission'));
      expect((await reviewProposal(requestId.toUpperCase())).json()).toEqual({ requestId });
      expect((await reviewProposal(randomUUID(), { base: quote, quote: base })).statusCode).toBe(200);
      expect(await app.db.selectFrom('pool_proposals').selectAll().execute()).toEqual([]);
      expect(submit).not.toHaveBeenCalled();
    });

    it('lists a new proposal as pending and keeps the pair occupied until it closes', async () => {
      const { id } = await accounts.findOrCreateAccount(app.db, app.issuer, 'operator', 'Operator');
      const other = await accounts.findOrCreateAccount(app.db, app.issuer, 'other', 'Other');
      const requestId = randomUUID();
      const insertProposal = (requestId: string, accountId = id, status: PublishedProposalStatus = 'PENDING') =>
        app.db
          .insertInto('pool_proposals')
          .values({
            request_id: requestId,
            operator_account_id: accountId,
            terms: JSON.stringify(terms),
            pair: toPoolPairKey(base, quote),
            ledger_user_id: 'operator',
            seed_command: JSON.stringify({ commandId: requestId, beginOffset: 0 }),
            proposal_cid: requestId,
            status,
          })
          .execute();
      await insertProposal(requestId);
      await insertProposal(randomUUID(), other.id, 'REJECTED');
      vi.mocked(packageManifest.loadRegistryPackages).mockRejectedValue(new Error('Registry unavailable'));
      expect(await listProposals()).toEqual([{ ...terms, requestId, status: 'PENDING', seed: null }]);
      await expect(insertProposal(randomUUID())).rejects.toMatchObject({ code: '23505' });
      const update = app.db.updateTable('pool_proposals').where('request_id', '=', requestId);
      await expect(update.set({ proposal_cid: null }).execute()).rejects.toMatchObject({ code: '23514' });
      await update.set({ status: 'EXPIRED' }).execute();
      expect(await listProposals()).toEqual([{ ...terms, requestId, status: 'EXPIRED', seed: null }]);
      await expect(insertProposal(randomUUID())).rejects.toMatchObject({ code: '23505' });
      await update.set({ status: 'WITHDRAWN' }).execute();
      await insertProposal(randomUUID());
      expect(await listProposals()).toHaveLength(2);
    });

    it('requires an active delegation to review proposals, but not to list them for recovery', async () => {
      vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValue([]);
      expect((await reviewProposal(randomUUID())).statusCode).toBe(403);
      expect((await app.request('operator', 'GET', route)).statusCode).toBe(200);
    });

    it.each([
      ['no login', 401],
      ['trader', 403],
    ] as const)('denies access with %s', async (who, status) => {
      const response =
        who === 'trader' ? await app.request(who, 'GET', route) : await app.requestAnonymously('GET', route);
      expect(response.statusCode).toBe(status);
      const id = randomUUID();
      const authorization =
        who === 'trader'
          ? await authorizeProposal(id, terms, toSubject('seed', who))
          : await app.requestAnonymously('PUT', `${route}/${id}/authorization`);
      expect(authorization.statusCode).toBe(status);
    });

    it('requires the account party to match the operator', async () => {
      vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue('other');
      expect((await reviewProposal(randomUUID())).statusCode).toBe(403);
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(403);
    });

    const operatorRights = [createActAs('operator'), createReadAs('dvv')];
    const allocations = { baseAllocation: 'base', quoteAllocation: 'quote' };
    const funded = { ...allocations, outcome: 'funded' } as const;
    const pending = { baseAllocation: null, quoteAllocation: null, outcome: 'pending' } as const;
    const loadProposal = () => app.db.selectFrom('pool_proposals').selectAll().executeTakeFirstOrThrow();
    function mockSeedTransaction(
      options: Parameters<canton.Ledger['submit']>[3],
      events: readonly object[] = [],
      reader = catalogue.operatorLedger,
      firstScanFrom?: number,
    ) {
      const { commandId, deduplicationOffset: begin = 0 } = options ?? {};
      const tx = { commandId, updateId: randomUUID(), offset: begin + 10 };
      vi.spyOn(reader, 'loadLedgerEnd').mockResolvedValue(tx.offset);
      const page = {
        lowestPageOffsetExclusive: begin,
        highestPageOffsetInclusive: tx.offset,
        updates: [{ update: { Transaction: { value: { ...tx, events } } } }],
      };
      const post = vi.spyOn(reader.api, 'post').mockResolvedValue(page);
      if (firstScanFrom !== undefined)
        post.mockResolvedValueOnce({ ...page, lowestPageOffsetExclusive: firstScanFrom });
      return tx as canton.Transaction;
    }

    async function authorizeCase(label: string, id = randomUUID(), changes?: Partial<PoolProposalTerms>) {
      const subject = toSubject('seed', label);
      const saveSubject = (subject: string) =>
        app.db.updateTable('accounts').set({ subject }).where('party_id', '=', 'operator').execute();
      await saveSubject(subject);
      const response = await authorizeProposal(id, changes, subject).finally(() => saveSubject('operator'));
      return response.statusCode;
    }

    function mockSeed(onSubmit?: (attempt: number) => unknown) {
      vi.mocked(catalogue.loadVenueDvv).mockRestore();
      vi.mocked(catalogue.loadSubmittingVenueDvv).mockRestore();
      vi.spyOn(canton, 'listServiceUserRights').mockResolvedValue(operatorRights);
      vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(10);
      vi.spyOn(catalogue.operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
      vi.spyOn(seed, 'prepareSeed').mockResolvedValue([]);
      vi.spyOn(seed, 'getSeedAllocations').mockReturnValue(funded);
      vi.spyOn(seed, 'verifySeedAllocations').mockResolvedValue(undefined);
      const submit = vi.spyOn(catalogue.operatorLedger, 'submit');
      return submit.mockImplementation(async (_actAs, _readAs, _commands, options) => {
        await onSubmit?.(submit.mock.calls.length);
        return mockSeedTransaction(options);
      });
    }

    it('honors a reservation made by a concurrent retry during seed preparation', async () => {
      const requestId = randomUUID();
      const submit = mockSeed(loseResponse);
      vi.mocked(seed.prepareSeed).mockImplementationOnce(async () => {
        expect((await authorizeProposal(requestId)).statusCode).toBe(503);
        return [];
      });
      expect((await authorizeProposal(requestId)).statusCode).toBe(503);
      expect(submit).toHaveBeenCalledOnce();
    });

    it('commits each command before submission and publishes a single pending proposal', async () => {
      const requestId = randomUUID();
      const submit = mockSeed();
      submit.mockImplementation(async (actAs, _readAs, [command], options) => {
        const { commandId, deduplicationOffset: beginOffset } = options ?? {};
        const row = await loadProposal();
        expect(row).toMatchObject({ request_id: requestId, status: null, proposal_cid: null });
        const first = submit.mock.calls.length === 1;
        expect(actAs).toEqual(['operator']);
        expect(first ? row.seed_command : row.proposal_command).toEqual({ commandId, beginOffset });
        if (first) {
          expect(row).toMatchObject({ terms, proposal_command: null });
          expect((await authorizeProposal(randomUUID(), { base: quote, quote: base })).statusCode).toBe(409);
          expect((await authorizeProposal(requestId)).statusCode).toBe(503);
          return mockSeedTransaction(options);
        }
        expect(row).toMatchObject({ base_allocation_cid: 'base', quote_allocation_cid: 'quote' });
        expect(await listProposals()).toMatchObject([
          { requestId, status: 'UNPUBLISHED', seed: { base: 'locked', quote: 'locked', canRecover: false } },
        ]);
        if (!command || !('ExerciseCommand' in command)) throw new Error('Expected a proposal exercise');
        const exercise = command.ExerciseCommand;
        expect(exercise).toMatchObject({
          templateId: factory.id,
          contractId: 'factory',
          choice: 'PoolFactory_ProposePool',
          choiceArgument: { settings: { poolId: requestId }, seed: { provider: 'operator', ...allocations } },
        });
        return mockSeedTransaction(options, [
          { ExercisedEvent: { ...exercise, actingParties: actAs, consuming: false, exerciseResult: 'proposal' } },
          { CreatedEvent: { templateId: proposal.id, contractId: 'proposal' } },
        ]);
      });
      expect((await authorizeProposal(requestId)).json()).toEqual({ requestId });
      const equivalent = { ...base, amount: base.amount + '0' };
      expect((await authorizeProposal(requestId, { base: equivalent })).json()).toEqual({ requestId });
      expect((await authorizeProposal(requestId, { feeBps: 31 })).statusCode).toBe(409);
      expect(submit.mock.calls.map((call) => call[3]?.deduplicationOffset)).toEqual([10, 20]);
      expect(submit.mock.calls[0]?.[3]?.commandId).not.toBe(submit.mock.calls[1]?.[3]?.commandId);
      expect(seed.verifySeedAllocations).toHaveBeenCalledWith(requestId, terms, allocations);
      expect((await loadProposal()).proposal_cid).toBe('proposal');
      expect(await listProposals()).toMatchObject([
        { ...terms, requestId, status: 'PENDING', seed: { base: 'locked', quote: 'locked', canRecover: false } },
      ]);
    });

    it.each([
      ['the DVV before funding', createActAs('dvv'), 0],
      ['any party before funding', { kind: { CanActAsAnyParty: { value: {} } } }, 0],
      ['the DVV after funding', createActAs('dvv'), 1],
    ] as const)('stops when the operator can act as %s', async (label, right, sent) => {
      const submit = mockSeed();
      const rights = vi.mocked(canton.listServiceUserRights);
      if (sent) rights.mockResolvedValueOnce(operatorRights);
      rights.mockResolvedValue([...operatorRights, right]);
      expect(await authorizeCase(label)).toBe(403);
      expect(submit).toHaveBeenCalledTimes(sent);
    });

    it('stops when delegation is lost after funding', async () => {
      const submit = mockSeed(() => vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValue([]));
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(403);
      expect(submit).toHaveBeenCalledOnce();
      expect(await loadProposal()).toMatchObject({ proposal_command: null, command_rejected: false });
    });

    it.each([
      ['funding', 0, 503],
      ['publication', 1, 409],
    ] as const)('reserves only funded pairs at the cutoff before %s', async (label, sent, retry) => {
      const submit = mockSeed();
      const end = vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd');
      if (sent) end.mockResolvedValueOnce(10).mockResolvedValueOnce(20);
      end.mockImplementationOnce(() => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(terms.settlementDeadline) - minDeadlineMs);
        return Promise.resolve(10);
      });
      expect(await authorizeCase(label)).toBe(409);
      expect(submit).toHaveBeenCalledTimes(sent);
      expect((await loadProposal()).command_rejected).toBe(true);
      vi.mocked(Date.now).mockRestore();
      expect(await authorizeCase(label)).toBe(retry);
    });

    it.each([
      ['an invalid command', 'INVALID_ARGUMENT'],
      ['a failed Daml assertion', 'FAILED_PRECONDITION'],
      ['a spent holding', 'NOT_FOUND'],
      ['participant backpressure', 'PARTICIPANT_BACKPRESSURE', 10],
      ['locked contracts', 'LOCAL_VERDICT_LOCKED_CONTRACTS', 10],
    ] as const)('releases the pair but retires the ID after %s', async (_label, code, grpc?: number) => {
      const requestId = randomUUID();
      const submit = mockSeed().mockRejectedValue(createCantonError({ code, grpcCodeValue: grpc }));
      expect((await authorizeProposal(requestId)).statusCode).toBe(409);
      expect((await authorizeProposal(requestId)).statusCode).toBe(409);
      expect(submit).toHaveBeenCalledOnce();
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(409);
      expect(submit).toHaveBeenCalledTimes(2);
      expect(await listProposals()).toEqual([]);
    });

    it('releases the pair on publication refusal and keeps the seed recoverable', async () => {
      mockSeed((attempt) => {
        if (attempt === 2) throw createCantonError({ code: 'PARTICIPANT_BACKPRESSURE', grpcCodeValue: 10 });
      });
      const id = randomUUID();
      expect((await authorizeProposal(id)).statusCode).toBe(409);
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('published');
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(200);
      await expireSeed();
      const refused = (await listProposals()).find((proposal) => proposal.requestId === id);
      expect(refused).toMatchObject({ status: 'REFUSED', seed: { base: 'locked', quote: 'locked', canRecover: true } });
    });

    const expireReservation = () => app.db.updateTable('pool_proposals').set({ publish_by: 'epoch' }).execute();

    it('keeps a late seed recoverable after a new request takes the pair', async () => {
      const id = randomUUID();
      const submit = mockSeed(async (attempt) => {
        if (attempt !== 1) return;
        await expireReservation();
        expect(await listProposals()).toEqual([]);
        expect((await authorizeProposal(randomUUID())).statusCode).toBe(200);
      });
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('published');
      expect((await authorizeProposal(id)).statusCode).toBe(409);
      expect((await authorizeProposal(id)).statusCode).toBe(409);
      expect(submit).toHaveBeenCalledTimes(3);
      const late = (await listProposals()).find((proposal) => proposal.requestId === id);
      expect(late).toMatchObject({ status: 'UNPUBLISHED', seed: { base: 'locked', quote: 'locked' } });
    });

    const partial = { ...pending, baseAllocation: 'base' };
    const loseResponse = () => {
      throw new Error('Lost response');
    };
    const pruneHistory = () =>
      vi.mocked(catalogue.operatorLedger.api.get).mockResolvedValue({ participantPrunedUpToInclusive: 20 });
    const failHistory = () =>
      vi.mocked(catalogue.operatorLedger.api.get).mockRejectedValue(createCantonError({ code: 'INVALID_ARGUMENT' }));
    it.each([
      ['neither allocation', pending, 1],
      ['only one allocation', partial, 1],
      ['a partial rejection', { ...partial, outcome: 'rejected' }, 1],
      ['no proposal exercise', funded, 2],
      ['a lost seed response', pending, 1, loseResponse],
      ['a lost proposal response', funded, 2, loseResponse],
      ['pruned seed history', pending, 1, pruneHistory],
      ['a failed proposal history lookup', funded, 2, failHistory],
    ] as const)('retains the pair and evidence after %s', async (label, result, count, fail?: () => void) => {
      const requestId = randomUUID();
      const submit = mockSeed((attempt) => {
        if (attempt === count) fail?.();
      });
      if (!fail) vi.mocked(seed.getSeedAllocations).mockReturnValue(result);
      const status = result.outcome === 'rejected' ? 409 : 503;
      expect(await authorizeCase(label, requestId)).toBe(status);
      expect(await authorizeCase(label, requestId)).toBe(status);
      expect(await authorizeCase(label, randomUUID(), { base: quote, quote: base })).toBe(409);
      expect(submit).toHaveBeenCalledTimes(count);
      expect(await loadProposal()).toMatchObject({
        command_rejected: result.outcome === 'rejected',
        base_allocation_cid: result.baseAllocation,
        quote_allocation_cid: result.quoteAllocation,
        proposal_cid: null,
        status: null,
      });
      const getLegState = (cid: string | null) => (cid ? 'locked' : 'unfunded');
      const seedState =
        result.baseAllocation || result.quoteAllocation
          ? { base: getLegState(result.baseAllocation), quote: getLegState(result.quoteAllocation), canRecover: false }
          : null;
      const listed = result.outcome === 'rejected' ? 'REFUSED' : 'UNPUBLISHED';
      expect(await listProposals()).toMatchObject([{ requestId, status: listed, seed: seedState }]);
    });

    it('refuses to publish a pair that a pool created outside the DEX took after funding', async () => {
      const requestId = randomUUID();
      const submit = mockSeed();
      submit.mockImplementationOnce((_actAs, _readAs, _commands, options) => {
        mockProposalVenue(createContract(pool.id, 'outside', { ...otherPool, ...settings }));
        vi.mocked(canton.listServiceUserRights).mockResolvedValue(operatorRights);
        return Promise.resolve(mockSeedTransaction(options));
      });
      expect((await authorizeProposal(requestId)).statusCode).toBe(409);
      expect(submit).toHaveBeenCalledOnce();
      expect(await loadProposal()).toMatchObject({ command_rejected: true, base_allocation_cid: 'base' });
    });

    const offsets = new Map<string, number>();
    async function reconcile() {
      const onError = vi.fn();
      await reconcilePoolProposals(app.db, onError, offsets);
      expect(onError).not.toHaveBeenCalled();
      return loadProposal();
    }

    async function expireSeed() {
      const expired = { ...terms, settlementDeadline: new Date(0).toISOString() };
      await app.db
        .updateTable('pool_proposals')
        .set({ terms: JSON.stringify(expired) })
        .execute();
      vi.spyOn(catalogue, 'loadSynchronizerId').mockResolvedValue('sync');
      const recordTime = vi.spyOn(canton, 'findRecordTime');
      const passRecordTime = (past: boolean) =>
        recordTime.mockResolvedValue(past ? BigInt(Date.now()) * 1_000_000n : 0n);
      passRecordTime(true);
      return passRecordTime;
    }

    const interfaceId = AllocationV2.Allocation.templateIdWithPackageId.replace(/^#/, '');
    function seedReturn(contractId: string, cancelled = false, changes = {}) {
      const output = { tag: cancelled ? 'AllocationResult_Cancelled' : 'AllocationResult_Withdrawn', value: {} };
      const exerciseResult = { output, authorizerHoldingCids: {}, meta: EMPTY_EXTRA_ARGS.meta };
      const choice = cancelled ? 'Allocation_Cancel' : 'Allocation_Withdraw';
      const actingParties = [cancelled ? terms.dvv : terms.operator];
      return {
        ExercisedEvent: {
          contractId,
          interfaceId,
          choice,
          actingParties,
          exerciseResult,
          consuming: false,
          ...changes,
        },
      };
    }

    it('releases an unpublished pair after recovery with pruned funding history', async () => {
      const id = randomUUID();
      const submit = mockSeed();
      vi.mocked(seed.verifySeedAllocations).mockRejectedValueOnce(new HttpError(503, 'Failed verification read'));
      expect((await authorizeProposal(id)).statusCode).toBe(503);
      expect((await loadProposal()).proposal_command).toBeNull();
      offsets.clear();
      await app.restart();
      await expireSeed();
      await expireReservation();
      pruneHistory();
      await reconcile();
      vi.spyOn(seed, 'prepareSeedRecovery').mockImplementation((_id, terms, _side, cid) =>
        Promise.resolve(createAllocationWithdrawalExercise(interfaceId, cid, terms.operator)),
      );
      function recover(side: 'base' | 'quote') {
        submit.mockImplementationOnce((_actors, _readers, _commands, options) =>
          Promise.resolve(
            mockSeedTransaction({ ...options, deduplicationOffset: side === 'base' ? 20 : 30 }, [seedReturn(side)]),
          ),
        );
        return app.request('operator', 'POST', `${route}/${id}/recovery`, { side });
      }
      expect((await recover('base')).statusCode).toBe(200);
      expect((await recover('quote')).statusCode).toBe(200);
      expect((await reconcile()).open_seed).toBe(false);
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('new-proposal');
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(200);
    });

    it('releases the pair when the DVV cancels the seed before publication', async () => {
      mockSeed((attempt) => {
        if (attempt === 2) throw createCantonError({ code: 'INVALID_ARGUMENT' });
      });
      vi.mocked(seed.verifySeedAllocations).mockImplementationOnce(async () => {
        const { seed_command } = await loadProposal();
        mockSeedTransaction(
          { deduplicationOffset: 20 },
          [seedReturn('base', true), seedReturn('quote', true)],
          catalogue.operatorLedger,
          seed_command.beginOffset,
        );
      });
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(409);
      expect((await loadProposal()).proposal_command?.beginOffset).toBe(30);
      const row = await reconcile();
      expect(row.base_recovery_update_id).toBeTypeOf('string');
      expect(row.quote_recovery_update_id).toBe(row.base_recovery_update_id);
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('published');
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(200);
    });

    it('recovers an unpublished seed after a lost response without releasing a funded pair early', async () => {
      const id = randomUUID();
      const submit = mockSeed().mockRejectedValueOnce(new Error('Lost response'));
      expect((await authorizeProposal(id)).statusCode).toBe(503);
      const { seed_command } = await loadProposal();
      mockSeedTransaction({ commandId: seed_command.commandId, deduplicationOffset: seed_command.beginOffset });
      const passRecordTime = await expireSeed();
      pruneHistory();
      expect((await reconcile()).command_rejected).toBe(false);
      vi.mocked(catalogue.operatorLedger.api.get).mockResolvedValue({ participantPrunedUpToInclusive: 0 });
      passRecordTime(false);
      expect(await reconcile()).toMatchObject({
        base_allocation_cid: 'base',
        quote_allocation_cid: 'quote',
        command_rejected: false,
      });
      expect(await listProposals()).toMatchObject([{ seed: { canRecover: false } }]);
      passRecordTime(true);
      expect(await reconcile()).toMatchObject({ command_rejected: true, status: null });
      expect(submit).toHaveBeenCalledOnce();
      const recover = (side: string) => app.request('operator', 'POST', `${route}/${id}/recovery`, { side });
      vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValue([]);
      vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValueOnce('successor');
      expect((await recover('base')).statusCode).toBe(403);
      vi.mocked(canton.listServiceUserRights).mockResolvedValueOnce([...operatorRights, createActAs('dvv')]);
      expect((await recover('base')).statusCode).toBe(403);
      vi.mocked(canton.listServiceUserRights).mockResolvedValueOnce([
        ...operatorRights,
        { kind: { CanActAsAnyParty: { value: {} } } },
      ]);
      expect((await recover('base')).statusCode).toBe(403);
      vi.mocked(canton.listServiceUserRights).mockResolvedValue([createActAs('operator')]);
      expect(await listProposals()).toMatchObject([{ requestId: id, status: 'REFUSED', seed: { canRecover: true } }]);
      vi.spyOn(canton, 'listActiveEvents').mockResolvedValue([]);
      expect((await recover('base')).statusCode).toBe(409);
      vi.spyOn(seed, 'prepareSeedRecovery').mockImplementation((_id, terms, _side, cid) =>
        Promise.resolve(createAllocationWithdrawalExercise(interfaceId, cid, terms.operator)),
      );
      await reconcile();
      submit.mockRejectedValue(new Error('Lost response'));
      expect((await recover('base')).statusCode).toBe(503);
      expect((await recover('base')).statusCode).toBe(503);
      const commandId = submit.mock.calls[1]?.[3]?.commandId;
      if (!commandId) throw new Error('Expected a recovery command');
      expect(submit.mock.calls[2]?.[3]?.commandId).toBe(commandId);
      const recovered = mockSeedTransaction({ commandId, deduplicationOffset: 20 }, [seedReturn('base')]);
      expect(await reconcile()).toMatchObject({
        base_recovery_update_id: recovered.updateId,
        quote_recovery_update_id: null,
      });
      expect((await recover('base')).statusCode).toBe(200);
      expect(submit).toHaveBeenCalledTimes(3);
      mockProposalVenue();
      vi.mocked(canton.listServiceUserRights).mockResolvedValue(operatorRights);
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(409);
      submit.mockImplementationOnce((_actors, _readers, _commands, options) =>
        Promise.resolve(
          mockSeedTransaction({ ...options, deduplicationOffset: recovered.offset }, [seedReturn('quote')]),
        ),
      );
      expect((await recover('quote')).statusCode).toBe(200);
      expect(submit.mock.calls[3]?.[3]?.commandId).not.toBe(commandId);
      expect(await listProposals()).toEqual([]);
      expect((await loadProposal()).base_allocation_cid).toBe('base');
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(503);
    });

    const closure = (choice: string, actor: string, contractId = 'published') => ({
      ExercisedEvent: {
        contractId,
        templateId: proposal.id,
        consuming: true,
        choice,
        actingParties: [actor],
      },
    });

    it('finds a publication and a later rejection without reissuing either command', async () => {
      const submit = mockSeed((attempt) => {
        if (attempt === 2) throw createCantonError({ code: 'UPDATE_NOT_FOUND', grpcCodeValue: 5 });
      });
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(503);
      const { seed_command, proposal_command: command } = await loadProposal();
      if (!command) throw new Error('Expected a recorded proposal command');
      await expireReservation();
      expect((await authorizeProposal(randomUUID())).statusCode).toBe(409);
      vi.spyOn(seed, 'findProposalCid').mockResolvedValue('published');
      mockSeedTransaction(
        { commandId: command.commandId, deduplicationOffset: command.beginOffset },
        [],
        catalogue.operatorLedger,
        seed_command.beginOffset,
      );
      expect((await reconcile()).status).toBe('PENDING');
      await reconcile();
      const rejected = mockSeedTransaction({ deduplicationOffset: 30 }, [
        closure('PoolProposal_Reject', 'dvv'),
        seedReturn('quote', true),
        seedReturn('base', false, { actingParties: ['dvv'] }),
        seedReturn('base', false, { exerciseResult: {} }),
      ]);
      expect(await reconcile()).toMatchObject({
        status: 'REJECTED',
        base_recovery_update_id: null,
        quote_recovery_update_id: rejected.updateId,
      });
      expect(submit).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['the proposal is active', 'published', true, 'EXPIRED'],
      ['record time has not passed the deadline', 'published', false, 'PENDING'],
      ['only another proposal is active', 'other', true, 'PENDING'],
      ['no proposal is visible', null, true, 'PENDING'],
    ] as const)('reconciles pruned history after a restart when %s', async (_, cid, past, status) => {
      const id = randomUUID();
      const submit = mockSeed();
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('published');
      expect((await authorizeProposal(id)).statusCode).toBe(200);
      const passRecordTime = await expireSeed();
      passRecordTime(false);
      await reconcile();
      await app.restart();
      offsets.clear();
      passRecordTime(past);
      const ledger = catalogue.operatorLedger;
      const end = await ledger.loadLedgerEnd();
      vi.mocked(ledger.api.get).mockResolvedValue({ participantPrunedUpToInclusive: end });
      vi.spyOn(ledger, 'listContracts').mockResolvedValue(cid ? [createContract(proposal.id, cid, settings)] : []);
      expect((await reconcile()).status).toBe(status);
      const events = [closure('PoolProposal_Withdraw', 'operator')];
      submit.mockImplementationOnce((_actors, _readers, _commands, options) =>
        Promise.resolve(mockSeedTransaction({ ...options, deduplicationOffset: end }, events)),
      );
      const withdrawal = await app.request('operator', 'POST', `${route}/${id}/withdraw`);
      expect(withdrawal.statusCode).toBe(status === 'EXPIRED' ? 200 : 409);
      expect((await loadProposal()).status).toBe(status === 'EXPIRED' ? 'WITHDRAWN' : 'PENDING');
    });

    it('withdraws only an expired proposal and records a lost response independently of both funds', async () => {
      const id = randomUUID();
      const withdraw = () => app.request('operator', 'POST', `${route}/${id}/withdraw`);
      const submit = mockSeed();
      vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce('published');
      expect((await authorizeProposal(id)).statusCode).toBe(200);
      expect((await withdraw()).statusCode).toBe(409);
      expect((await app.request('operator', 'POST', `${route}/${id}/recovery`, { side: 'base' })).statusCode).toBe(409);
      const [prior] = await venueStore.listUnresolvedProposals(app.db, catalogue.operatorLedger.identity.userId);
      await expireSeed();
      expect((await reconcile()).status).toBe('EXPIRED');
      await reconcile();
      submit.mockRejectedValueOnce(new Error('Lost response'));
      expect((await withdraw()).statusCode).toBe(503);
      mockSeedTransaction({ deduplicationOffset: 30 }, [closure('PoolProposal_Withdraw', 'operator')]);
      expect(await reconcile()).toMatchObject({
        status: 'WITHDRAWN',
        base_recovery_update_id: null,
        quote_recovery_update_id: null,
      });
      await venueStore.saveProposalProgress(app.db, id, { status: 'EXPIRED' }, prior?.revision);
      expect((await withdraw()).statusCode).toBe(200);
      expect(submit).toHaveBeenCalledTimes(3);
    });

    describe('DVV decisions', () => {
      const governance = '/v1/governance/pool-proposals';
      const proposalCid = 'a'.repeat(138);
      const acceptance = `${governance}/accept`;
      const rejection = `${governance}/reject`;
      let reviewId: string;
      let dvvSubject: string;
      const acceptProposal = (changes: object = {}) =>
        app.request(dvvSubject, 'POST', acceptance, { proposalCid, reviewId, ...changes });
      const rejectProposal = (changes: object = {}) =>
        app.request(dvvSubject, 'POST', rejection, { proposalCid, reviewId, ...changes });
      const accountId = randomUUID();
      const ledger = new canton.Ledger('http://participant.test', {
        configUrl: new URL('http://auth.test/discovery'),
        userId: 'dvv-service',
        clientId: 'dvv-service',
        clientSecret: 'local',
      });

      beforeEach(async ({ task }) => {
        dvvSubject = toSubject('dvv', task.name);
        reviewId = 'review';
        const account = { issuer: app.issuer, display_name: 'DVV', role: 'DVV' } as const;
        await app.db.deleteFrom('accounts').where('role', '=', 'DVV').execute();
        await app.db
          .insertInto('accounts')
          .values([
            { ...account, id: accountId, subject: dvvSubject, party_id: 'dvv' },
            { ...account, id: randomUUID(), subject: 'other-dvv', party_id: 'other' },
          ])
          .execute();
      });

      it.each([
        ['no login', 401],
        ['governance-trader', 403],
        ['operator', 403],
        ['other-dvv', 403],
      ] as const)('denies governance access with %s', async (subject, status) => {
        const request = (method: 'GET' | 'POST', path: string, payload?: object) =>
          subject === 'no login' ? app.requestAnonymously(method, path) : app.request(subject, method, path, payload);
        expect((await request('GET', governance)).statusCode).toBe(status);
        expect((await request('POST', acceptance, { proposalCid, reviewId })).statusCode).toBe(status);
        expect((await request('POST', rejection, { proposalCid, reviewId })).statusCode).toBe(status);
      });

      it('lists pools and states for the DVV without grants or operator privileges', async () => {
        const list = vi.spyOn(catalogue.operatorLedger, 'listContracts');
        const value = { ...createPoolValue(base.id), lockedSupply: goldPool.reserves.lockedSupply };
        list.mockResolvedValueOnce([createContract(pool.id, goldPool.poolId, value), goldState]);
        const { poolId, reserves } = goldPool;
        expect((await app.request(dvvSubject, 'GET', '/v1/pools')).json()).toMatchObject([
          { poolId, reserves, hasPoolAccess: false },
        ]);
        expect(list).toHaveBeenCalledExactlyOnceWith('dvv', [pool, venueTemplates.state]);
        expect((await app.request('other-dvv', 'GET', '/v1/pools')).statusCode).toBe(403);
        expect((await app.request(dvvSubject, 'GET', route)).statusCode).toBe(403);
        expect((await app.request(dvvSubject, 'POST', '/v1/admin/pools/pause', { poolId })).statusCode).toBe(403);
      });

      const mockDvvRights = (...rights: readonly ReturnType<typeof createActAs>[]) =>
        vi
          .mocked(canton.listServiceUserRights)
          .mockImplementation((reader) => Promise.resolve(reader === ledger ? [...rights] : operatorRights));

      const listReviews = async () => (await app.request(dvvSubject, 'GET', governance)).json<PoolProposalReview[]>();

      async function mockAcceptance() {
        const requestId = randomUUID();
        const { contracts } = mockProposalVenue();
        const operatorSubmit = mockSeed();
        vi.spyOn(seed, 'findProposalCid').mockResolvedValueOnce(proposalCid);
        expect((await authorizeProposal(requestId)).statusCode).toBe(200);
        const command = operatorSubmit.mock.calls[1]?.[2][0];
        if (!command || !('ExerciseCommand' in command)) throw new Error('Expected the proposal command');
        const exercise = command.ExerciseCommand;
        const { operator, dvv, factoryCid } = terms;
        const value = { ...parties, factoryCid, ...requireObject(exercise.choiceArgument) };
        const active = createContract(proposal.id, proposalCid, value, [operator]);
        contracts.push(active);
        vi.spyOn(authority, 'loadDvvLedger').mockResolvedValue(ledger);
        vi.spyOn(ledger, 'loadPrimaryParty').mockResolvedValue(dvv);
        vi.spyOn(ledger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
        vi.spyOn(canton, 'listActiveContracts').mockResolvedValue(contracts);
        mockDvvRights(createActAs(dvv));
        const origin = { ExercisedEvent: { ...exercise, actingParties: [operator], exerciseResult: proposalCid } };
        const created = { CreatedEvent: { templateId: proposal.id, contractId: proposalCid } };
        const history = (events: object[]) => mockSeedTransaction({ deduplicationOffset: 20 }, events, ledger);
        history([origin, created]);
        const submit = vi.spyOn(ledger, 'submit').mockRejectedValue(new Error('Unexpected submission'));
        const [review] = await listReviews();
        if (!review?.reviewId) throw new Error('Expected a verified review');
        reviewId = review.reviewId;
        return { review, submit, contracts, active, loseOrigin: () => history([created]) };
      }

      it.each([
        [
          'missing credentials',
          503,
          () => vi.mocked(authority.loadDvvLedger).mockRejectedValue(new HttpError(503, 'Unavailable')),
        ],
        ['a different primary party', 403, () => vi.spyOn(ledger, 'loadPrimaryParty').mockResolvedValue('other')],
        ['extra rights', 403, () => mockDvvRights(createActAs('dvv'), createActAs('operator'))],
      ] as const)('refuses decisions by a service with %s', async (_, status, changeService) => {
        const { submit } = await mockAcceptance();
        changeService();
        expect((await acceptProposal()).statusCode).toBe(status);
        expect((await rejectProposal()).statusCode).toBe(status);
        expect(submit).not.toHaveBeenCalled();
        expect((await loadProposal()).acceptance_command).toBeNull();
      });

      it('shows another operator’s proposal without blocking acceptance of the same pair', async () => {
        const evidence = await mockAcceptance();
        const other = { ...evidence.active.value, venueOperator: 'other' };
        evidence.contracts.push(createContract(proposal.id, 'other', other, ['other']));
        expect(await listReviews()).toMatchObject([evidence.review, { proposalCid: 'other', reviewId: null }]);
        mockCreation(evidence);
        expect((await acceptProposal()).statusCode).toBe(200);
      });

      it('accepts only the reviewed CID and ignores unrenderable proposals', async () => {
        const { review, contracts, active, submit } = await mockAcceptance();
        const invalidSettings = {
          ...requireObject(active.value.settings),
          poolId: ' ',
          quoteToken: createPoolToken('USD'),
        };
        contracts.push(
          createContract(proposal.id, 'invalid', { ...active.value, settings: invalidSettings }),
          createContract(proposal.id, 'empty', {
            ...active.value,
            settings: { ...invalidSettings, poolId: 'other', quoteToken: createPoolToken('') },
          }),
        );
        expect(await listReviews()).toEqual([review]);
        expect((await acceptProposal({ actAs: ['operator'] })).statusCode).toBe(400);
        expect((await acceptProposal({ reviewId: 'stale' })).statusCode).toBe(409);
        expect((await rejectProposal({ actAs: ['operator'] })).statusCode).toBe(400);
        expect((await rejectProposal({ reviewId: 'stale' })).statusCode).toBe(409);
        expect(submit).not.toHaveBeenCalled();
      });

      type Evidence = Awaited<ReturnType<typeof mockAcceptance>>;
      it.each([
        ['a manual creation', ({ loseOrigin }: Evidence) => loseOrigin()],
        ['pruned history', () => vi.mocked(ledger.api.get).mockResolvedValue({ participantPrunedUpToInclusive: 30 })],
        [
          'an archived factory',
          ({ contracts }: Evidence) =>
            contracts.splice(
              contracts.findIndex((c) => c.templateId === factory.id),
              1,
            ),
        ],
        [
          'an inverted pair',
          ({ contracts }: Evidence) => contracts.push(createContract(pool.id, 'other', { ...otherPool, ...settings })),
        ],
        [
          'another proposal using the new LP instrument',
          ({ contracts, review }: Evidence) =>
            contracts.push(
              createContract(proposal.id, 'other', {
                ...proposalOrigin,
                settings: {
                  ...settings,
                  baseToken: createPoolToken(''),
                  quoteToken: createPoolToken(toLpSymbol(review.requestId)),
                },
              }),
            ),
        ],
        [
          'altered terms',
          ({ active }: Evidence) => Object.assign(requireObject(active.value.settings), { feeBps: '31' }),
        ],
        [
          'an unavailable allocation',
          () => vi.mocked(seed.verifySeedAllocations).mockRejectedValue(new Error('Missing')),
        ],
      ] as const)('keeps the proposal read only after %s', async (_, change) => {
        const evidence = await mockAcceptance();
        change(evidence);
        expect(await listReviews()).toMatchObject([{ proposalCid, reviewId: null }]);
        expect((await acceptProposal()).statusCode).toBe(409);
        expect((await rejectProposal()).statusCode).toBe(409);
        expect(evidence.submit).not.toHaveBeenCalled();
        expect((await loadProposal()).acceptance_command).toBeNull();
      });

      it('rejects the reviewed proposal once and leaves both seed allocations for recovery', async () => {
        const { review, submit } = await mockAcceptance();
        const { dvv } = review;
        const choice = 'PoolProposal_Reject';
        submit.mockImplementationOnce(async (actAs, readAs, commands, options) => {
          expect((await loadProposal()).acceptance_command).toMatchObject({ accountId, reviewId, decision: 'reject' });
          expect((await rejectProposal()).statusCode).toBe(503);
          expect((await acceptProposal()).statusCode).toBe(409);
          expect([actAs, readAs]).toEqual([[dvv], []]);
          expect(commands).toEqual([
            { ExerciseCommand: { templateId: proposal.id, contractId: proposalCid, choice, choiceArgument: {} } },
          ]);
          return mockSeedTransaction(options, [closure(choice, dvv, proposalCid)], ledger);
        });
        const response = await rejectProposal();
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ proposalCid });
        expect(await listProposals()).toMatchObject([
          {
            ...terms,
            requestId: review.requestId,
            status: 'REJECTED',
            seed: { base: 'locked', quote: 'locked', canRecover: false },
          },
        ]);
        expect(await loadProposal()).toMatchObject({
          creation: null,
          base_allocation_cid: allocations.baseAllocation,
          quote_allocation_cid: allocations.quoteAllocation,
          base_recovery_update_id: null,
          quote_recovery_update_id: null,
        });
        await app.restart();
        expect((await rejectProposal()).json()).toEqual({ proposalCid });
        expect((await rejectProposal({ reviewId: 'another' })).statusCode).toBe(409);
        expect((await acceptProposal()).statusCode).toBe(409);
        expect(submit).toHaveBeenCalledOnce();
      });

      it.each([
        ['a different proposal', closure('PoolProposal_Reject', 'dvv')],
        ['a different actor', closure('PoolProposal_Reject', 'operator', proposalCid)],
      ] as const)('does not record a rejection for %s', async (_, event) => {
        const { submit } = await mockAcceptance();
        submit.mockImplementationOnce((_actAs, _readAs, _commands, options) =>
          Promise.resolve(mockSeedTransaction(options, [event], ledger)),
        );
        expect((await rejectProposal()).statusCode).toBe(503);
        expect((await loadProposal()).status).toBe('PENDING');
        expect((await rejectProposal()).statusCode).toBe(503);
        expect(submit).toHaveBeenCalledOnce();
      });

      const cids = { poolCid: 'pool', configCid: 'config', stateCid: 'state', receiptCid: 'receipt' };
      function mockCreation({ review, submit }: Evidence, receiptChanges = {}) {
        const { dvv, operator, base, quote } = review;
        const { poolCid, configCid, stateCid, receiptCid } = cids;
        const created = (templateId: string, contractId: string, nodeId: number, fields = {}) => ({
          CreatedEvent: {
            templateId,
            contractId,
            nodeId,
            signatories: [dvv],
            createArgument: { ...parties, poolCid, ...fields },
          },
        });
        const amounts = { baseAmount: base.amount, quoteAmount: quote.amount, lockedSupply: '1' };
        const receipt = {
          requestId: seed.createSeedSettlement(review.requestId, review).id,
          trader: operator,
          outcome: { tag: 'LiquiditySeeded', value: amounts },
          ...receiptChanges,
        };
        submit.mockImplementationOnce(async (actAs, readAs, commands, options) => {
          const saved = (await loadProposal()).acceptance_command;
          const { commandId, deduplicationOffset: beginOffset } = options ?? {};
          expect(saved).toMatchObject({ accountId, dvv, reviewId, commandId, beginOffset });
          expect((await acceptProposal()).statusCode).toBe(503);
          expect([actAs, readAs]).toEqual([[dvv], []]);
          const asset = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };
          const exercise = {
            templateId: proposal.id,
            contractId: proposalCid,
            choice: 'PoolProposal_Accept',
            choiceArgument: { seedArgs: { base: asset, quote: asset } },
          };
          expect(commands).toEqual([{ ExerciseCommand: exercise }]);
          return mockSeedTransaction(
            options,
            [
              {
                ExercisedEvent: {
                  ...exercise,
                  actingParties: actAs,
                  consuming: true,
                  nodeId: 0,
                  lastDescendantNodeId: 4,
                  exerciseResult: cids,
                },
              },
              created(pool.id, poolCid, 1, { lockedSupply: '1' }),
              created(config.id, configCid, 2),
              created(venueTemplates.state.id, stateCid, 3, {
                baseReserve: base.amount,
                quoteReserve: quote.amount,
                lpTokenSupply: '1',
              }),
              created('dex:Pool:LiquidityReceipt', receiptCid, 4, receipt),
            ],
            ledger,
          );
        });
      }

      it('persists the decision before submission and records the four contracts only once', async () => {
        const evidence = await mockAcceptance();
        mockCreation(evidence);
        const result = { proposalCid, poolId: cids.poolCid };
        expect((await acceptProposal()).json()).toEqual(result);
        expect(seed.verifySeedAllocations).toHaveBeenLastCalledWith(evidence.review.requestId, terms, allocations, {
          ledger,
          offset: 30,
        });
        expect((await acceptProposal()).json()).toEqual(result);
        expect((await acceptProposal({ reviewId: 'another' })).statusCode).toBe(409);
        expect((await rejectProposal()).statusCode).toBe(409);
        expect(evidence.submit).toHaveBeenCalledOnce();
        const { creation } = await loadProposal();
        expect(creation).toMatchObject({ ...cids, nodeId: 0, offset: 40 });
        expect(creation?.updateId).toBeTypeOf('string');
        expect(await listProposals()).toEqual([
          { ...terms, requestId: evidence.review.requestId, status: 'CREATED', seed: null },
        ]);
      });

      it('records the original creation after a lost write without another DVV signature', async () => {
        const evidence = await mockAcceptance();
        expect((await reconcile()).status).toBe('PENDING');
        mockCreation(evidence);
        vi.spyOn(venueStore, 'savePoolCreation').mockRejectedValueOnce(new Error('Lost write'));
        expect((await acceptProposal()).statusCode).toBe(500);
        vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(40);
        const page = requireObject(await vi.mocked(ledger.api.post).mock.results.at(-1)?.value);
        vi.mocked(catalogue.operatorLedger.api.post).mockResolvedValue({ ...page, lowestPageOffsetExclusive: 20 });
        vi.mocked(canton.listActiveContracts).mockResolvedValue([]);
        expect(await reconcile()).toMatchObject({ status: 'CREATED', creation: { ...cids, offset: 40 } });
        expect((await acceptProposal()).json()).toEqual({ proposalCid, poolId: cids.poolCid });
        expect(await listProposals()).toMatchObject([{ status: 'CREATED', seed: null }]);
        expect(evidence.submit).toHaveBeenCalledOnce();
      });

      it('does not submit if the review expires while saving the decision', async () => {
        const { review, submit } = await mockAcceptance();
        const save = venueStore.saveAcceptance;
        vi.spyOn(venueStore, 'saveAcceptance').mockImplementationOnce(async (...args) => {
          await save(...args);
          vi.spyOn(Date, 'now').mockReturnValue(review.reviewUntilMs);
        });
        expect((await acceptProposal()).statusCode).toBe(409);
        expect(submit).not.toHaveBeenCalled();
        expect((await loadProposal()).acceptance_command?.rejected).toBe(true);
      });

      it('does not register a receipt from another seed', async () => {
        const evidence = await mockAcceptance();
        mockCreation(evidence, { requestId: 'other' });
        expect((await acceptProposal()).statusCode).toBe(503);
        expect(evidence.submit.mock.settledResults).toMatchObject([{ type: 'fulfilled' }]);
        expect((await loadProposal()).creation).toBeNull();
      });

      it('distinguishes a failed history read from a rejected acceptance', async () => {
        const { submit } = await mockAcceptance();
        submit.mockImplementationOnce((_actAs, _readAs, _commands, options) => {
          const tx = mockSeedTransaction(options, [], ledger);
          vi.mocked(ledger.api.post).mockRejectedValue(createCantonError({ code: 'INVALID_ARGUMENT' }));
          return Promise.resolve(tx);
        });
        expect((await acceptProposal()).statusCode).toBe(503);
        expect(submit.mock.settledResults).toMatchObject([{ type: 'fulfilled' }]);
        expect((await loadProposal()).creation).toBeNull();
      });

      it.each([
        ['a lost response', new Error('Lost response'), 503],
        ['a rejection', createCantonError({ code: 'INVALID_ARGUMENT' }), 409],
      ] as const)('keeps the decision after %s without signing again on restart', async (_, error, status) => {
        const { submit } = await mockAcceptance();
        submit.mockRejectedValue(error);
        expect((await acceptProposal()).statusCode).toBe(status);
        await app.restart();
        expect((await acceptProposal()).statusCode).toBe(status);
        expect(submit).toHaveBeenCalledOnce();
        expect(await loadProposal()).toMatchObject({
          acceptance_command: { accountId, reviewId },
          status: 'PENDING',
          creation: null,
        });
      });
    });
  });
});
