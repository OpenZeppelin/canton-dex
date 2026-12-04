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
      createContract(pool.id, 'pool', {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'BASE' } },
        quoteToken: { instrument: { id: 'QUOTE' } },
      }),
      ...(state === 'active without pools' ? [] : [createContract(config.id, 'config', { ...venue, poolCid: 'pool' })]),
    ]);
    const db = createUnusedDatabase();
    return { rights, listContracts, list: () => catalogue.loadOperatorPools(db, operator) };
  }

  it.each([
    ['active', { outcome: 'delegated', pools: [{ poolId: 'pool', name: 'BASE/QUOTE' }] }],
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
