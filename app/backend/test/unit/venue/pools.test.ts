import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Caller } from '../../../src/iam/authentication.js';
import * as accounts from '../../../src/iam/store.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { registerVenueRoutes } from '../../../src/venue/route.js';
import { createUnusedDatabase } from '../../database-fixture.js';
import { createActAs, createReadAs } from '../../ledger-fixture.js';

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
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};

afterEach(() => vi.restoreAllMocks());

describe('operator pools', () => {
  it('lists delegated pools only for operators', async () => {
    const app = Fastify();
    const pools = [{ poolId: 'pool', name: 'BASE/QUOTE' }];
    const operatorPools = vi.fn<catalogue.OperatorPools>().mockResolvedValue({ outcome: 'delegated', pools });
    let caller = trader;
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = caller;
      done();
    });
    registerVenueRoutes(app, operatorPools);

    try {
      const traderResponse = await app.inject('/v1/pools');
      expect(traderResponse.statusCode).toBe(200);
      expect(traderResponse.json()).toEqual([]);
      expect(operatorPools).not.toHaveBeenCalled();

      caller = operator;
      const operatorResponse = await app.inject('/v1/pools');
      expect(operatorResponse.statusCode).toBe(200);
      expect(operatorResponse.json()).toEqual(pools);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['active', { outcome: 'delegated', pools: [{ poolId: 'pool', name: 'BASE/QUOTE' }] }],
    ['active without pools', { outcome: 'delegated', pools: [] }],
    ['revoked', { outcome: 'not-delegated' }],
    ['handed over', { outcome: 'not-delegated' }],
  ] as const)('scopes eligible pools to the venue while delegation is %s', async (state, expected) => {
    vi.spyOn(accounts, 'loadAccountParty').mockResolvedValue('operator');
    const ledger = catalogue.operatorLedger;
    const rights = vi
      .spyOn(canton, 'listServiceUserRights')
      .mockResolvedValue([createActAs('operator'), createReadAs('operator'), createReadAs('dvv')]);
    const { delegation, pool, config } = templates;
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'loadPrimaryParty').mockResolvedValue('operator');
    const createContract = (contractId: string, templateId: string, value: Record<string, unknown>) => ({
      contractId,
      templateId,
      value,
      createdEventBlob: 'blob',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const venue = { dvv: 'dvv', venueOperator: 'operator' };
    const listContracts = vi.spyOn(ledger, 'listContracts').mockResolvedValue([
      createContract('other-delegation', delegation.id, { ...venue, dvv: 'other-dvv' }),
      ...(state === 'revoked'
        ? []
        : [
            createContract('delegation', delegation.id, {
              ...venue,
              venueOperator: state === 'handed over' ? 'successor' : 'operator',
            }),
          ]),
      createContract('pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'BASE' } },
        quoteToken: { instrument: { id: 'QUOTE' } },
      }),
      ...(state === 'active without pools' ? [] : [createContract('config', config.id, { ...venue, poolCid: 'pool' })]),
    ]);
    const db = createUnusedDatabase();
    const list = () => catalogue.loadOperatorPools(db, operator);
    expect(await list()).toEqual(expected);
    expect(listContracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config]);
    if (state === 'active') {
      for (const readers of [['operator'], ['dvv', 'other-dvv']]) {
        rights.mockResolvedValueOnce([createActAs('operator'), ...readers.map(createReadAs)]);
        await expect(list()).rejects.toMatchObject({ status: 503 });
      }
      expect(listContracts).toHaveBeenCalledTimes(1);
    }
  });
});
