import { describe, expect, it } from 'vitest';
import { PoolAccess } from '../../src/canton/packages.js';
import { at, items, text } from '../support/json.js';
import { withBackend } from './support/backend.js';
import { scenario } from './support/scenario.js';
import { onboard, until } from './support/traders.js';

const ADMIN = '/v1/admin/pool-access-requests';

describe.runIf(scenario('pools'))('pool access after onboarding', () => {
  it('keeps every pool visible and grants requested access only after an operator decision', () =>
    withBackend(async (test) => {
      const initialPool = await test.poolId();
      const additional = await test.fixtures.db
        .selectFrom('test_token_pools as t')
        .innerJoin('pools as p', 'p.pool_id', 't.pool_id')
        .select('p.pool_id')
        .where('t.pair', '=', 'ETH/USDC')
        .where('p.active', '=', true)
        .executeTakeFirstOrThrow();
      const poolId = additional.pool_id;
      const trader = await onboard(test, 'pool-access', [initialPool]);
      const token = await test.token(trader.name);
      const operator = await test.token('operator');
      const dvv = await test.token('dvv');
      const onboarding = await test.request('GET', '/v1/onboardings/mine', token, undefined, 200);
      const access = async () => items(await test.request('GET', '/v1/pool-access', token, undefined, 200));
      const target = async () => (await access()).find((entry) => at(entry, 'poolId') === poolId);
      const requests = async () => items(await test.request('GET', ADMIN, operator, undefined, 200));
      const endpoint = `/v1/pools/${poolId}/access-requests`;

      await test.request('GET', '/v1/pool-access', undefined, undefined, 401);
      const catalog = items(await test.request('GET', '/v1/pools', token, undefined, 200));
      expect(catalog.map((pool) => text(pool, 'poolId'))).toEqual(expect.arrayContaining([initialPool, poolId]));
      await test.request('GET', `/v1/pools/${poolId}`, token, undefined, 200);
      expect((await access()).find((entry) => at(entry, 'poolId') === initialPool)).toMatchObject({ hasAccess: true });
      expect(await target()).toEqual({ poolId, hasAccess: false, request: null });

      const [first, duplicate] = await Promise.all([
        test.request('POST', endpoint, token, {}, 202),
        test.request('POST', endpoint, token, {}, 202),
      ]);
      const rejectedId = text(first, 'id');
      expect(text(duplicate, 'id')).toBe(rejectedId);
      expect(first).toMatchObject({ poolId, trader: trader.party, status: 'PENDING' });
      expect(await target()).toMatchObject({ hasAccess: false, request: { id: rejectedId, status: 'PENDING' } });

      for (const forbidden of [token, dvv]) {
        await test.request('GET', ADMIN, forbidden, undefined, 403);
        for (const action of ['approve', 'reject']) {
          await test.request('POST', `${ADMIN}/${rejectedId}/decision`, forbidden, { action }, 403);
        }
      }
      expect((await requests()).filter((request) => text(request, 'id') === rejectedId)).toHaveLength(1);
      await test.request('POST', `${ADMIN}/${rejectedId}/decision`, operator, { action: 'reject' }, 200);
      expect(await target()).toMatchObject({ hasAccess: false, request: { id: rejectedId, status: 'REJECTED' } });

      const reapplied = await test.request('POST', endpoint, token, {}, 202);
      const requestId = text(reapplied, 'id');
      expect(requestId).not.toBe(rejectedId);
      expect(text(await test.request('POST', endpoint, token, {}, 202), 'id')).toBe(requestId);
      const approving = await test.request(
        'POST',
        `${ADMIN}/${requestId}/decision`,
        operator,
        { action: 'approve' },
        202,
      );
      expect(approving).toMatchObject({ id: requestId, status: 'APPROVING' });

      await until(
        async () => {
          const current = await target();
          expect(at(current, 'request', 'status'), JSON.stringify(current)).not.toBe('FAILED');
          return at(current, 'hasAccess') === true && at(current, 'request', 'status') === 'APPROVED';
        },
        55_000,
        500,
      );
      expect((await requests()).filter((request) => at(request, 'trader') === trader.party)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: rejectedId, status: 'REJECTED' }),
          expect.objectContaining({ id: requestId, status: 'APPROVED' }),
        ]),
      );
      await test.request('POST', endpoint, token, {}, 409);
      await test.request('POST', `${ADMIN}/${requestId}/decision`, operator, { action: 'approve' }, 200);

      const ledger = test.fixtures.operatorLedger();
      const grants = await ledger.activeContracts(await ledger.primaryParty(), PoolAccess);
      expect(
        grants.filter(
          (event) =>
            at(event.createArgument, 'trader') === trader.party && at(event.createArgument, 'poolCid') === poolId,
        ),
      ).toHaveLength(1);
      const after = await test.request('GET', '/v1/onboardings/mine', token, undefined, 200);
      expect(at(after, 'ledgerSteps')).toEqual(at(onboarding, 'ledgerSteps'));
      expect((await access()).find((entry) => at(entry, 'poolId') === initialPool)).toMatchObject({ hasAccess: true });
    }));
});
