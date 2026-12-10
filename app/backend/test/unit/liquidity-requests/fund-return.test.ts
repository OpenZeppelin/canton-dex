import { randomUUID } from 'node:crypto';
import type { LiquidityRequestKind, Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveDepositPreparation } from '../../../src/deposits/store.js';
import { createSettlementStore, saveRecordedRequest } from '../../../src/liquidity-requests/store.js';
import { returnUnsettledRequestFunds } from '../../../src/liquidity-requests/workflow.js';
import type { PoolRequestResult, RequestRejection } from '../../../src/platform/database.js';
import { saveWithdrawalPreparation } from '../../../src/withdrawals/store.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import { createCommittedSettlement, settledRequest } from '../../settlement-fixture.js';
import { createStoredWithdrawalPreparation } from '../../withdrawal-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const recorded = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'lock' };
const tables = { deposit: 'deposit_requests', withdrawal: 'withdrawal_requests' } as const;

describe.skipIf(!hasDatabase)('returning request funds', () => {
  const app = useOnboardingApp();
  const ledger = { returnRequestFunds: vi.fn<(...args: unknown[]) => Promise<void>>() };
  const onError = vi.fn();
  let traderAccountId: string;

  beforeEach(async ({ task }) => {
    await sql`TRUNCATE withdrawal_requests, deposit_requests, settlements CASCADE`.execute(app.db);
    traderAccountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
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
    const attempt = { ...pending, poolId: 'pool', commandId: randomUUID(), operator: 'operator', beginOffset: 100 };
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
      .selectFrom(tables[kind])
      .select('id')
      .where('return_funds_after', 'is not', null)
      .orderBy('created_at')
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

  it('reports a failed return and retries it after a delay without holding back the others', async () => {
    const failing = await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    await seedCommittedRequest('deposit', { outcome: 'skipped', reason: 'Expired' });
    const error = new Error('Canton unavailable');
    ledger.returnRequestFunds.mockRejectedValueOnce(error);

    await returnFunds('deposit');
    expect(onError).toHaveBeenCalledExactlyOnceWith(error, failing);
    expect(await listDue('deposit')).toEqual([{ id: failing }]);

    await returnFunds('deposit');
    expect(ledger.returnRequestFunds).toHaveBeenCalledTimes(2);
    await app.db
      .updateTable('deposit_requests')
      .set({ return_funds_after: sql<string>`now()` })
      .where('id', '=', failing)
      .execute();
    await returnFunds('deposit');
    expect([ledger.returnRequestFunds.mock.calls.length, await listDue('deposit')]).toEqual([3, []]);
  });
});
