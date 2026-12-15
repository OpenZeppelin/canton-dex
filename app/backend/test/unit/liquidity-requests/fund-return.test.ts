import { randomUUID } from 'node:crypto';
import type { LiquidityRequestKind, LiquidityRequestPage, LiquidityRequestSummary, Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveDepositPreparation } from '../../../src/deposits/store.js';
import {
  createSettlementStore,
  FUND_RETURN_MAX_FAILURES,
  requestTables,
  saveRecordedRequest,
} from '../../../src/liquidity-requests/store.js';
import { returnUnsettledRequestFunds } from '../../../src/liquidity-requests/workflow.js';
import { ensureSchema, type PoolRequestResult, type RequestRejection } from '../../../src/platform/database.js';
import { savePoolPause } from '../../../src/venue/store.js';
import { saveWithdrawalPreparation } from '../../../src/withdrawals/store.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import { createCommittedSettlement, queued, settledRequest, settledResult } from '../../settlement-fixture.js';
import { createStoredWithdrawalPreparation } from '../../withdrawal-fixture.js';
import { createReviewablePool, hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposits/deposit-ledger.js'));
vi.mock(import('../../../src/withdrawals/withdrawal-ledger.js'));

const recorded = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'lock' };
const requestPaths = { deposit: '/v1/deposit-requests', withdrawal: '/v1/withdrawal-requests' } as const;
const expired = { outcome: 'skipped', reason: 'Expired' } as const;

describe.skipIf(!hasDatabase)('returning request funds', () => {
  const app = useOnboardingApp();
  const ledger = { returnRequestFunds: vi.fn<(...args: unknown[]) => Promise<void>>() };
  const onError = vi.fn();
  let trader: string;
  let traderAccountId: string;

  beforeEach(async ({ task }) => {
    await sql`TRUNCATE withdrawal_requests, deposit_requests, settlements, paused_pools CASCADE`.execute(app.db);
    trader = task.name;
    traderAccountId = (await app.request(trader, 'GET', '/v1/me')).json<Profile>().accountId;
    ledger.returnRequestFunds.mockReset().mockResolvedValue(undefined);
    onError.mockClear();
  });

  async function seedRecordedRequest(kind: LiquidityRequestKind) {
    const id = randomUUID();
    if (kind === 'deposit')
      await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(id, 'pool'));
    else await saveWithdrawalPreparation(app.db, traderAccountId, createStoredWithdrawalPreparation(id, 'pool'));
    await saveRecordedRequest(app.db, kind, id, recorded);
    return id;
  }

  /** Opens an attempt of the kind's queued requests, as the settlement engine does. */
  async function openAttempt<K extends LiquidityRequestKind>(kind: K) {
    const store = createSettlementStore(kind);
    const pending = await store.findNextSettlement(app.db, 'pool');
    if (!pending) throw new Error('No recorded request to settle');
    const attempt = {
      requests: pending.requests,
      poolId: 'pool',
      commandId: randomUUID(),
      operator: 'operator',
      beginOffset: 100,
    };
    await store.insertSettlement(app.db, attempt);
    return { store, attempt };
  }

  /** Seeds a recorded request of the kind whose committed attempt left it with the pool's result. */
  async function seedCommittedRequest(kind: LiquidityRequestKind, result: PoolRequestResult) {
    const id = await seedRecordedRequest(kind);
    const { store, attempt } = await openAttempt(kind);
    await store.saveSettlementResult(app.db, attempt, createCommittedSettlement(attempt, { [id]: result }));
    return id;
  }

  /** Seeds a recorded deposit whose attempt the rejection closed, with the other queued requests the attempt took. */
  async function seedRejectedDeposit(rejection: RequestRejection) {
    const id = await seedRecordedRequest('deposit');
    const { store, attempt } = await openAttempt('deposit');
    const result = { outcome: 'rejected', ledgerOffset: 1, requestResults: { [id]: rejection } } as const;
    await store.saveSettlementResult(app.db, attempt, result);
    return id;
  }

  const listDue = (kind: LiquidityRequestKind) =>
    app.db
      .selectFrom(requestTables[kind])
      .select('id')
      .where('return_funds_after', 'is not', null)
      .orderBy('created_at')
      .execute();

  /** The seconds until each due request's next return, rounded. */
  const listRetryDelays = () =>
    app.db
      .selectFrom('deposit_requests')
      .select(['id', sql<number>`round(extract(epoch from return_funds_after - now()))::int`.as('delay')])
      .where('return_funds_after', 'is not', null)
      .execute();

  const makeDue = (id: string) =>
    app.db
      .updateTable('deposit_requests')
      .set({ return_funds_after: sql<string>`now()` })
      .where('id', '=', id)
      .execute();

  const returnFunds = (kind: LiquidityRequestKind) => returnUnsettledRequestFunds(app.db, kind, ledger, onError);

  it.each([
    ['an expired deposit', 'Expired', 'Deadline'],
    ['a deposit below its minimum', 'BelowMinLpOut', 'Limit'],
    ['a deposit outside its ratio band', 'RatioOutOfBand', 'Limit'],
    ['a deposit with a foreign grant', 'AccessMismatch', 'Access'],
    ['a deposit with altered terms', 'TermsInvalid', 'Terms'],
    ['a deposit whose trader runs the venue', 'TraderNotDistinct', 'Terms'],
    ['a deposit with a mismatched allocation', 'AllocationMismatch', 'Terms'],
    ['a deposit skipped for a reason from a newer pool package', 'Unknown', 'Limit'],
  ] as const)('returns the funds of %s once', async (_label, reason, cancelReason) => {
    await seedCommittedRequest('deposit', { outcome: 'skipped', reason });

    await returnFunds('deposit');
    await returnFunds('deposit');

    expect(ledger.returnRequestFunds).toHaveBeenCalledExactlyOnceWith(
      'pool',
      expect.objectContaining({ allocations: recorded, settlementId: expect.any(String) as string }),
      cancelReason,
    );
    expect(await listDue('deposit')).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['its grant ended', 'grant-archived', 'Access'],
    ['its grant is inactive', 'grant-inactive', 'Access'],
    ['an allocation was archived', 'allocation-archived', 'Terms'],
  ] as const)('returns the funds of a deposit rejected because %s', async (_label, outcome, cancelReason) => {
    await seedRejectedDeposit({ outcome, contractId: 'contract', ledgerOffset: 1 });
    await returnFunds('deposit');
    expect(ledger.returnRequestFunds).toHaveBeenCalledExactlyOnceWith('pool', expect.anything(), cancelReason);
  });

  it.each([
    ['a withdrawal below its minimum payout', 'BelowMinPayout'],
    ['a withdrawal above the circulating supply', 'ExceedsSupply'],
  ] as const)('returns the funds of %s', async (_label, reason) => {
    await seedCommittedRequest('withdrawal', { outcome: 'skipped', reason });
    await returnFunds('withdrawal');
    expect(ledger.returnRequestFunds).toHaveBeenCalledExactlyOnceWith('pool', expect.anything(), 'Limit');
  });

  it('leaves settled requests, requests that may still settle and the other kind alone', async () => {
    await seedCommittedRequest('withdrawal', { outcome: 'skipped', reason: 'BelowMinPayout' });
    await seedCommittedRequest('deposit', settledRequest);
    await seedRecordedRequest('deposit');
    await openAttempt('deposit');
    await seedRecordedRequest('deposit');

    await returnFunds('deposit');

    expect(ledger.returnRequestFunds).not.toHaveBeenCalled();
    expect(await listDue('deposit')).toEqual([]);
  });

  it('returns only the funds of the deposit a rejected attempt closed, not of those it put back in the queue', async () => {
    await seedRecordedRequest('deposit');
    const rejected = await seedRejectedDeposit({ outcome: 'grant-archived', contractId: 'grant', ledgerOffset: 1 });
    expect(await listDue('deposit')).toEqual([{ id: rejected }]);
  });

  it('returns no funds in a paused pool until the operator resumes it', async () => {
    await seedCommittedRequest('withdrawal', { outcome: 'skipped', reason: 'BelowMinPayout' });
    await savePoolPause(app.db, { poolId: 'pool', paused: true });

    await returnFunds('withdrawal');
    expect(ledger.returnRequestFunds).not.toHaveBeenCalled();
    await savePoolPause(app.db, { poolId: 'pool', paused: false });
    await returnFunds('withdrawal');
    expect(ledger.returnRequestFunds).toHaveBeenCalledOnce();
  });

  it('returns funds on a database that an older backend created without the pause table', async () => {
    await seedCommittedRequest('withdrawal', { outcome: 'skipped', reason: 'BelowMinPayout' });
    await sql`DROP TABLE paused_pools`.execute(app.db);

    await ensureSchema(app.db);
    await returnFunds('withdrawal');
    expect(ledger.returnRequestFunds).toHaveBeenCalledOnce();
  });

  it('reports a failed return and retries it after a delay that doubles, without holding back the others', async () => {
    const failing = await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    const error = new Error('Canton unavailable');
    ledger.returnRequestFunds.mockRejectedValueOnce(error);

    await returnFunds('deposit');
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, failing);
    expect(await listRetryDelays()).toEqual([{ id: failing, delay: 30 }]);

    await returnFunds('deposit');
    expect(ledger.returnRequestFunds).toHaveBeenCalledTimes(2);
    ledger.returnRequestFunds.mockRejectedValueOnce(error);
    await makeDue(failing);
    await returnFunds('deposit');
    expect(await listRetryDelays()).toEqual([{ id: failing, delay: 60 }]);
    await makeDue(failing);
    await returnFunds('deposit');
    expect([ledger.returnRequestFunds.mock.calls.length, await listDue('deposit')]).toEqual([4, []]);
  });

  it('holds a request while its return runs', async () => {
    const id = await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    let held: unknown;
    ledger.returnRequestFunds.mockImplementationOnce(async () => {
      held = await listRetryDelays();
    });
    await returnFunds('deposit');
    expect(held).toEqual([{ id, delay: 300 }]);
  });

  const notSettled = { outcome: 'not-settled', reason: 'Deadline', cause: 'Expired' } as const;
  const retryAt = '2099-01-01T00:00:10Z';
  const deferred = { outcome: 'deferred', cause: 'BelowMinPayout', deferrals: 2, retryAt } as const;

  /** Seeds a recorded request that the settlement dry run deferred twice, until the retry time given. */
  async function seedDeferredRequest(kind: LiquidityRequestKind, deferredUntil = retryAt) {
    const id = await seedRecordedRequest(kind);
    await app.db
      .updateTable(requestTables[kind])
      .set({ deferral_reason: 'BelowMinPayout', deferred_until: deferredUntil, settlement_deferrals: 2 })
      .where('id', '=', id)
      .execute();
    return id;
  }
  const seedSkippedRequest = (kind: LiquidityRequestKind) => seedCommittedRequest(kind, expired);

  it.each([
    ['a queued deposit', 'deposit', seedRecordedRequest, queued],
    ['a settled deposit', 'deposit', (kind) => seedCommittedRequest(kind, settledRequest), settledResult],
    ['a settled withdrawal', 'withdrawal', (kind) => seedCommittedRequest(kind, settledRequest), settledResult],
    [
      'a skipped deposit whose funds are returning',
      'deposit',
      seedSkippedRequest,
      { ...notSettled, funds: 'returning' },
    ],
    [
      'a skipped withdrawal whose funds returned',
      'withdrawal',
      async (kind) => {
        const id = await seedSkippedRequest(kind);
        await returnFunds(kind);
        return id;
      },
      { ...notSettled, funds: 'returned' },
    ],
    [
      'a skipped deposit whose return was given up',
      'deposit',
      async (kind) => {
        const id = await seedSkippedRequest(kind);
        await app.db
          .updateTable(requestTables[kind])
          .set({ return_funds_after: null, fund_return_failures: FUND_RETURN_MAX_FAILURES })
          .where('id', '=', id)
          .execute();
        return id;
      },
      { ...notSettled, funds: 'locked' },
    ],
    ['a deferred withdrawal', 'withdrawal', seedDeferredRequest, deferred],
    [
      'a deferred deposit past its retry time',
      'deposit',
      (kind) => seedDeferredRequest(kind, '2026-01-01T00:00:10Z'),
      queued,
    ],
    [
      'a deposit rejected because its grant ended',
      'deposit',
      () => seedRejectedDeposit({ outcome: 'grant-archived', contractId: 'grant', ledgerOffset: 1 }),
      { outcome: 'not-settled', reason: 'Access', cause: 'grant-archived', funds: 'returning' },
    ],
  ] as const satisfies readonly [
    string,
    LiquidityRequestKind,
    (kind: LiquidityRequestKind) => Promise<string>,
    object,
  ][])('reports the result of %s to its trader and the operator', async (_label, kind, seed, result) => {
    const requestId = await seed(kind);
    app.loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [createReviewablePool('pool')] });
    const status = await app.request(trader, 'GET', `${requestPaths[kind]}/${requestId}`);
    const page = await app.request('operator', 'GET', requestPaths[kind]);
    expect([status.json(), page.json<LiquidityRequestPage<LiquidityRequestSummary>>().items]).toEqual([
      { outcome: 'confirmed', requestId, result },
      [expect.objectContaining({ requestId, status: 'confirmed', result })],
    ]);
  });

  it('gives up a return after five failures and reports it', async () => {
    const id = await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    const error = new Error('Canton unavailable');
    ledger.returnRequestFunds.mockRejectedValue(error);

    for (let failures = 0; failures < 5; failures++) {
      await makeDue(id);
      await returnFunds('deposit');
    }
    await returnFunds('deposit');

    expect(ledger.returnRequestFunds).toHaveBeenCalledTimes(5);
    expect(onError).toHaveBeenLastCalledWith(new Error('Gave up returning the funds', { cause: error }), id);
    expect(await listDue('deposit')).toEqual([]);
  });
});
