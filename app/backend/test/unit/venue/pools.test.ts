import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Caller } from '../../../src/iam/authentication.js';
import * as accounts from '../../../src/iam/store.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { registerVenueRoutes } from '../../../src/venue/route.js';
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
  hasPoolAccess: true,
};
const goldPool = {
  poolId: 'gold-pool',
  name: 'deXAU/cUSDC',
  baseSymbol: 'deXAU',
  quoteSymbol: 'cUSDC',
  hasPoolAccess: false,
};

afterEach(() => vi.restoreAllMocks());

describe('pool catalogue route', () => {
  it('uses the trader catalogue or the operator delegation for the authenticated role', async () => {
    const app = Fastify();
    const loadOperatorPools = vi
      .fn<catalogue.OperatorPools>()
      .mockResolvedValue({ outcome: 'delegated', pools: [bitcoinPool] });
    const loadTraderPools = vi.fn<catalogue.TraderPools>().mockResolvedValue([bitcoinPool, goldPool]);
    let caller = trader;
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = caller;
      done();
    });
    registerVenueRoutes(app, { loadOperatorPools, loadTraderPools });

    try {
      const traderResponse = await app.inject('/v1/pools');
      expect(traderResponse.statusCode).toBe(200);
      expect(traderResponse.json()).toEqual([bitcoinPool, goldPool]);
      expect(loadTraderPools).toHaveBeenCalledExactlyOnceWith(trader);
      expect(loadOperatorPools).not.toHaveBeenCalled();

      caller = operator;
      const operatorResponse = await app.inject('/v1/pools');
      expect(operatorResponse.statusCode).toBe(200);
      expect(operatorResponse.json()).toEqual([bitcoinPool]);
      expect(loadOperatorPools).toHaveBeenCalledExactlyOnceWith(operator);
      expect(loadTraderPools).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

describe('operator pools', () => {
  /** Fakes the venue's contracts as the DVV shows them while the operator's delegation is in `state`. */
  function mockDelegation(state: 'active' | 'active without pools' | 'revoked' | 'handed over') {
    vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue('operator');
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
        baseToken: { instrument: { id: bitcoinPool.baseSymbol } },
        quoteToken: { instrument: { id: bitcoinPool.quoteSymbol } },
      }),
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
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config]);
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
  it('shows all venue pools and reflects only the account party’s active grants', async () => {
    const db = createUnusedDatabase();
    const loadAccountParty = vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue('trader-party');
    const ledger = catalogue.operatorLedger;
    vi.spyOn(canton, 'listServiceUserRights').mockResolvedValue([
      createActAs('operator'),
      createReadAs('operator'),
      createReadAs('dvv'),
    ]);
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
    vi.spyOn(ledger, 'loadPrimaryParty').mockResolvedValue('operator');
    const { pool, access } = venueTemplates;
    const pools = [
      createContract(pool.id, 'bitcoin-pool', {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'dCBTC', admin: 'registry' } },
        quoteToken: { instrument: { id: 'cUSDC', admin: 'registry' } },
        lockedSupply: '100',
      }),
      createContract(pool.id, 'gold-pool', {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'deXAU' } },
        quoteToken: { instrument: { id: 'cUSDC' } },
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
    const listContracts = vi
      .spyOn(ledger, 'listContracts')
      .mockResolvedValueOnce([...pools, ...otherGrants, activeGrant]);
    const list = () => catalogue.loadTraderPools(db, trader);
    expect(await list()).toEqual([bitcoinPool, goldPool]);
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [pool, access]);
    expect(loadAccountParty).toHaveBeenCalledExactlyOnceWith(db, trader.account.id);

    listContracts.mockResolvedValueOnce([...pools, ...otherGrants]);
    expect(await list()).toEqual([{ ...bitcoinPool, hasPoolAccess: false }, goldPool]);

    loadAccountParty.mockResolvedValueOnce(null);
    listContracts.mockResolvedValueOnce(pools);
    expect(await list()).toEqual([{ ...bitcoinPool, hasPoolAccess: false }, goldPool]);
    expect(listContracts).toHaveBeenLastCalledWith('dvv', [pool]);
  });
});
