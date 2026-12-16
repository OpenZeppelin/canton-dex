import { randomUUID } from 'node:crypto';
import type { Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { depositLedger } from '../../../src/deposits/deposit-ledger.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposits/store.js';
import { recordDepositRequests } from '../../../src/deposits/workflow.js';
import { allocations, createStoredDepositPreparation, depositPoolId, depositTerms } from '../../deposit-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposits/deposit-ledger.js'));

describe.skipIf(!hasDatabase)('background deposit recording', () => {
  const app = useOnboardingApp();
  const ledger = vi.mocked(depositLedger);
  const recorded = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'locked' };
  const onError = vi.fn();
  const record = () => recordDepositRequests({ db: app.db, ledger }, onError);
  let accountId: string;

  async function prepareLinkedDeposit() {
    const stored = createStoredDepositPreparation(randomUUID(), depositPoolId);
    await saveDepositPreparation(app.db, accountId, stored);
    return stored;
  }

  const makeDue = (id: string) =>
    app.db
      .updateTable('deposit_requests')
      .set({ confirm_after: sql`now()` })
      .where('id', '=', id)
      .execute();
  /** The failed checks and how many seconds remain until the next check. */
  const loadRecordCheck = (id: string) =>
    app.db
      .selectFrom('deposit_requests')
      .select([
        'record_check_failures as failures',
        sql<number>`round(extract(epoch from confirm_after - now()))::int`.as('retrySeconds'),
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const loadRequest = (id: string) =>
    app.db
      .selectFrom('deposit_requests')
      .select(['confirmation', 'confirm_after'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  beforeEach(async ({ task }) => {
    await app.db.deleteFrom('deposit_requests').execute();
    accountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    ledger.findDepositAllocations.mockReset();
    ledger.isRecordTimePast.mockReset();
    onError.mockClear();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(depositTerms.settlementDeadline) + ledgerTimeToleranceMs);
  });

  it('queues a linked wallet’s committed deposit without a client callback while another request is unreadable', async () => {
    const unreadable = await prepareLinkedDeposit();
    const committed = await prepareLinkedDeposit();
    const unreadableId = unreadable.preparation.requestId;
    const error = new Error('Incomplete ledger history');
    ledger.isRecordTimePast.mockResolvedValue(true);
    ledger.findDepositAllocations.mockImplementation(({ preparation }) =>
      preparation.requestId === unreadableId ? Promise.reject(error) : Promise.resolve(recorded),
    );

    await Promise.all([record(), record()]);

    expect(onError).toHaveBeenCalledOnce();
    expect(ledger.findDepositAllocations).toHaveBeenCalledTimes(2);
    expect(ledger.findDepositAllocations).toHaveBeenCalledWith(committed);
    expect(await depositSettlementStore.findNextSettlement(app.db, depositPoolId)).toMatchObject({
      requests: [{ preparation: { requestId: committed.preparation.requestId }, allocations: recorded }],
    });
    const pending = await loadRequest(unreadableId);
    expect(pending.confirmation).toBeNull();
    expect(pending.confirm_after).not.toBeNull();

    await makeDue(unreadableId);
    ledger.findDepositAllocations.mockResolvedValueOnce(recorded);
    await record();
    expect((await loadRequest(unreadableId)).confirmation).toEqual(recorded);
  });

  it('backs off a check that keeps failing up to half a minute and resets it once a check runs', async () => {
    const { preparation } = await prepareLinkedDeposit();
    ledger.isRecordTimePast.mockResolvedValue(false);
    ledger.findDepositAllocations.mockRejectedValue(new Error('Participant unavailable'));

    const checks = [];
    for (let check = 0; check < 4; check++) {
      await makeDue(preparation.requestId);
      await record();
      checks.push(await loadRecordCheck(preparation.requestId));
    }
    expect(checks).toEqual([
      { failures: 1, retrySeconds: 5 },
      { failures: 2, retrySeconds: 10 },
      { failures: 3, retrySeconds: 20 },
      { failures: 4, retrySeconds: 30 },
    ]);
    await makeDue(preparation.requestId);
    ledger.findDepositAllocations.mockResolvedValueOnce(undefined);
    await record();
    expect(await loadRecordCheck(preparation.requestId)).toEqual({ failures: 0, retrySeconds: 5 });
    expect(onError).toHaveBeenCalledTimes(4);
  });

  it('retires an unsigned deposit only after a synchronizer checkpoint and a scan without allocations', async () => {
    const { preparation } = await prepareLinkedDeposit();
    ledger.isRecordTimePast.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    ledger.findDepositAllocations.mockResolvedValue(undefined);

    await record();
    expect((await loadRequest(preparation.requestId)).confirm_after).not.toBeNull();
    await makeDue(preparation.requestId);
    await record();
    expect(await loadRequest(preparation.requestId)).toEqual({ confirmation: null, confirm_after: null });
    await record();
    expect(ledger.findDepositAllocations).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });
});
