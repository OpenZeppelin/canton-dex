import { randomUUID } from 'node:crypto';
import type { Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { depositLedger } from '../../../src/deposit-requests/deposit-ledger.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposit-requests/store.js';
import { reconcilePendingDeposits } from '../../../src/deposit-requests/workflow.js';
import { allocations, createStoredDepositPreparation, depositPoolId, depositTerms } from '../../deposit-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposit-requests/deposit-ledger.js'));

describe.skipIf(!hasDatabase)('background deposit reconciliation', () => {
  const app = useOnboardingApp();
  const ledger = vi.mocked(depositLedger);
  const evidence = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'locked' };
  const onError = vi.fn();
  const reconcile = () => reconcilePendingDeposits({ db: app.db, ledger }, onError);
  let accountId: string;

  async function prepareLinkedDeposit() {
    const stored = createStoredDepositPreparation(randomUUID(), depositPoolId);
    await saveDepositPreparation(app.db, accountId, stored);
    return stored;
  }

  const makeDue = (id: string) =>
    app.db
      .updateTable('deposit_requests')
      .set({ reconcile_after: sql`now()` })
      .where('id', '=', id)
      .execute();
  const loadRequest = (id: string) =>
    app.db
      .selectFrom('deposit_requests')
      .select(['confirmation', 'reconcile_after'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  beforeEach(async ({ task }) => {
    await app.db.deleteFrom('deposit_requests').execute();
    accountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    ledger.findDepositAllocations.mockReset();
    ledger.hasRecordedAfter.mockReset();
    onError.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(depositTerms.settlementDeadline) + ledgerTimeToleranceMs);
  });

  it('queues a linked wallet’s committed deposit without a client callback while another request is unreadable', async () => {
    const unreadable = await prepareLinkedDeposit();
    const committed = await prepareLinkedDeposit();
    const unreadableId = unreadable.preparation.requestId;
    const error = new Error('Incomplete ledger history');
    ledger.hasRecordedAfter.mockResolvedValue(true);
    ledger.findDepositAllocations.mockImplementation(({ preparation }) =>
      preparation.requestId === unreadableId ? Promise.reject(error) : Promise.resolve(evidence),
    );

    await Promise.all([reconcile(), reconcile()]);

    expect(onError).toHaveBeenCalledOnce();
    expect(ledger.findDepositAllocations).toHaveBeenCalledTimes(2);
    expect(ledger.findDepositAllocations).toHaveBeenCalledWith(committed);
    expect(await depositSettlementStore.findNextSettlement(app.db, depositPoolId)).toMatchObject({
      id: committed.preparation.requestId,
      request: { allocations: evidence },
    });
    const pending = await loadRequest(unreadableId);
    expect(pending.confirmation).toBeNull();
    expect(pending.reconcile_after).not.toBeNull();

    await makeDue(unreadableId);
    ledger.findDepositAllocations.mockResolvedValueOnce(evidence);
    await reconcile();
    expect((await loadRequest(unreadableId)).confirmation).toEqual(evidence);
  });

  it('retires an unsigned deposit only after a synchronizer checkpoint and a scan without allocations', async () => {
    const { preparation } = await prepareLinkedDeposit();
    ledger.hasRecordedAfter.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    ledger.findDepositAllocations.mockResolvedValue(undefined);

    await reconcile();
    expect((await loadRequest(preparation.requestId)).reconcile_after).not.toBeNull();
    await makeDue(preparation.requestId);
    await reconcile();
    expect(await loadRequest(preparation.requestId)).toEqual({ confirmation: null, reconcile_after: null });
    await reconcile();
    expect(ledger.findDepositAllocations).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });
});
