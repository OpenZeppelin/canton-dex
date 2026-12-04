import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Caller } from '../../../src/iam/authentication.js';
import * as accounts from '../../../src/iam/store.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { registerVenueRoutes } from '../../../src/venue/route.js';
import { unusedDatabase } from '../../database-fixture.js';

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
const actAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });
const readAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  state: { id: 'dex:Pool:PoolState', query: '#dex:Pool:PoolState' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};
const contract = (contractId: string, templateId: string, value: Record<string, unknown>) => ({
  contractId,
  templateId,
  value,
  createdEventBlob: 'blob',
});
const bitcoinPool = {
  poolId: 'bitcoin-pool',
  name: 'dCBTC/cUSDC',
  baseSymbol: 'dCBTC',
  quoteSymbol: 'cUSDC',
  hasPoolAccess: true,
  spotPrice: '9007199254740993.0000000001',
};
const goldPool = {
  poolId: 'gold-pool',
  name: 'deXAU/cUSDC',
  baseSymbol: 'deXAU',
  quoteSymbol: 'cUSDC',
  hasPoolAccess: false,
  spotPrice: '0.6666666667',
};
const bitcoinState = contract('bitcoin-state', templates.state.id, {
  dvv: 'dvv',
  poolCid: 'bitcoin-pool',
  baseReserve: '1.0000000000',
  quoteReserve: '9007199254740993.0000000001',
});
const goldState = contract('gold-state', templates.state.id, {
  dvv: 'dvv',
  poolCid: 'gold-pool',
  baseReserve: '3',
  quoteReserve: '2',
});

afterEach(() => vi.restoreAllMocks());

describe('pool catalogue route', () => {
  it('uses the trader catalogue or the operator delegation for the authenticated role', async () => {
    const app = Fastify();
    const operatorPools = vi.fn<catalogue.OperatorPools>().mockResolvedValue([bitcoinPool]);
    const traderPools = vi.fn<catalogue.TraderPools>().mockResolvedValue([bitcoinPool, goldPool]);
    let caller = trader;
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = caller;
      done();
    });
    registerVenueRoutes(app, { operatorPools, traderPools });

    try {
      const traderResponse = await app.inject('/v1/pools');
      expect(traderResponse.statusCode).toBe(200);
      expect(traderResponse.json()).toEqual([bitcoinPool, goldPool]);
      expect(traderPools).toHaveBeenCalledExactlyOnceWith(trader);
      expect(operatorPools).not.toHaveBeenCalled();

      caller = operator;
      const operatorResponse = await app.inject('/v1/pools');
      expect(operatorResponse.statusCode).toBe(200);
      expect(operatorResponse.json()).toEqual([bitcoinPool]);
      expect(operatorPools).toHaveBeenCalledExactlyOnceWith(operator);
      expect(traderPools).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});

describe('operator pools', () => {
  it.each([
    ['active', [bitcoinPool]],
    ['active without pools', []],
    ['revoked', null],
    ['handed over', null],
  ] as const)('scopes eligible pools to the venue while delegation is %s', async (state, expected) => {
    vi.spyOn(accounts, 'accountParty').mockResolvedValue('operator');
    const ledger = catalogue.operatorLedger;
    const rights = vi
      .spyOn(canton, 'serviceUserRights')
      .mockResolvedValue([actAs('operator'), readAs('operator'), readAs('dvv')]);
    const { delegation, pool, config } = templates;
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    const venue = { dvv: 'dvv', venueOperator: 'operator' };
    const contracts = vi.spyOn(ledger, 'contracts').mockResolvedValue([
      contract('other-delegation', delegation.id, { ...venue, dvv: 'other-dvv' }),
      ...(state === 'revoked'
        ? []
        : [
            contract('delegation', delegation.id, {
              ...venue,
              venueOperator: state === 'handed over' ? 'successor' : 'operator',
            }),
          ]),
      contract('bitcoin-pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'dCBTC' } },
        quoteToken: { instrument: { id: 'cUSDC' } },
      }),
      contract('gold-pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'deXAU' } },
        quoteToken: { instrument: { id: 'cUSDC' } },
      }),
      contract('other-config', config.id, { ...venue, venueOperator: 'other-operator', poolCid: 'gold-pool' }),
      bitcoinState,
      goldState,
      ...(state === 'active without pools'
        ? []
        : [contract('config', config.id, { ...venue, poolCid: 'bitcoin-pool' })]),
    ]);
    const db = unusedDatabase();
    const list = () => catalogue.operatorPools(db, operator);
    expect(await list()).toEqual(expected);
    expect(contracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config, templates.state]);
    if (state === 'active') {
      for (const readers of [['operator'], ['dvv', 'other-dvv']]) {
        rights.mockResolvedValueOnce([actAs('operator'), ...readers.map(readAs)]);
        await expect(list()).rejects.toMatchObject({ status: 503 });
      }
      expect(contracts).toHaveBeenCalledTimes(1);
    }
  });
});

describe('trader pools', () => {
  it('shows all venue pools and reflects only the account party’s active grants', async () => {
    const db = unusedDatabase();
    const accountParty = vi.spyOn(accounts, 'accountParty').mockResolvedValue('trader-party');
    const ledger = catalogue.operatorLedger;
    vi.spyOn(canton, 'serviceUserRights').mockResolvedValue([actAs('operator'), readAs('operator'), readAs('dvv')]);
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    const { pool, state, access } = templates;
    const pools = [
      contract('bitcoin-pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'dCBTC', admin: 'registry' } },
        quoteToken: { instrument: { id: 'cUSDC', admin: 'registry' } },
        lockedSupply: '100',
      }),
      contract('gold-pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'deXAU' } },
        quoteToken: { instrument: { id: 'cUSDC' } },
      }),
      contract('another-venue-pool', pool.id, { dvv: 'another-dvv' }),
    ];
    const otherGrants = [
      contract('other-trader', access.id, { dvv: 'dvv', trader: 'other-party', poolCid: 'gold-pool' }),
      contract('other-venue', access.id, { dvv: 'another-dvv', trader: 'trader-party', poolCid: 'gold-pool' }),
      contract('other-pool', access.id, { dvv: 'dvv', trader: 'trader-party', poolCid: 'other-pool' }),
    ];
    const activeGrant = contract('active-grant', access.id, {
      dvv: 'dvv',
      trader: 'trader-party',
      poolCid: 'bitcoin-pool',
    });
    const otherVenueState = contract('other-venue-state', state.id, { ...goldState.value, dvv: 'another-dvv' });
    const contracts = vi
      .spyOn(ledger, 'contracts')
      .mockResolvedValueOnce([...pools, ...otherGrants, activeGrant, goldState, bitcoinState, otherVenueState]);
    const list = () => catalogue.traderPools(db, trader);
    expect(await list()).toEqual([bitcoinPool, goldPool]);
    expect(contracts).toHaveBeenCalledExactlyOnceWith('dvv', [pool, state, access]);
    expect(accountParty).toHaveBeenCalledExactlyOnceWith(db, trader.account.id);

    const updatedBitcoinState = contract('next-bitcoin-state', state.id, {
      ...bitcoinState.value,
      baseReserve: '300',
      quoteReserve: '0.0000000001',
    });
    const duplicateGoldState = contract('duplicate-gold-state', state.id, goldState.value);
    contracts.mockResolvedValueOnce([...pools, ...otherGrants, updatedBitcoinState, goldState, duplicateGoldState]);
    expect(await list()).toEqual([
      { ...bitcoinPool, hasPoolAccess: false, spotPrice: '0.0000000000003333333333' },
      { ...goldPool, spotPrice: null },
    ]);

    accountParty.mockResolvedValueOnce(null);
    contracts.mockResolvedValueOnce([...pools, goldState]);
    expect(await list()).toEqual([{ ...bitcoinPool, hasPoolAccess: false, spotPrice: null }, goldPool]);
    expect(contracts).toHaveBeenLastCalledWith('dvv', [pool, state]);
  });
});
