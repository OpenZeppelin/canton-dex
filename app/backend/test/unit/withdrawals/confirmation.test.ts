import { randomUUID } from 'node:crypto';
import type { Profile } from '@canton-dex/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { saveWithdrawalPreparation, withdrawalSettlementStore } from '../../../src/withdrawals/store.js';
import { withdrawalLedger } from '../../../src/withdrawals/withdrawal-ledger.js';
import { recordWithdrawalRequests } from '../../../src/withdrawals/workflow.js';
import { allocations, depositPoolId } from '../../deposit-fixture.js';
import { createStoredWithdrawalPreparation } from '../../withdrawal-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/withdrawals/withdrawal-ledger.js'));

describe.skipIf(!hasDatabase)('background withdrawal recording', () => {
  const app = useOnboardingApp();
  const ledger = vi.mocked(withdrawalLedger);
  const recorded = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'locked' };
  const onError = vi.fn();
  let accountId: string;

  async function prepareLinkedWithdrawal() {
    const stored = createStoredWithdrawalPreparation(randomUUID(), depositPoolId);
    await saveWithdrawalPreparation(app.db, accountId, stored);
    return stored.preparation.requestId;
  }

  beforeEach(async ({ task }) => {
    await app.db.deleteFrom('withdrawal_requests').execute();
    accountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    onError.mockClear();
    const { settlementDeadline } = createStoredWithdrawalPreparation('', depositPoolId).preparation.quote;
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(settlementDeadline) + ledgerTimeToleranceMs);
  });

  it('queues a linked wallet’s committed withdrawal without a client callback and retires an unsigned one', async () => {
    const committed = await prepareLinkedWithdrawal();
    const unsigned = await prepareLinkedWithdrawal();
    ledger.isRecordTimePast.mockResolvedValue(true);
    ledger.findWithdrawalAllocations.mockImplementation(({ preparation }) =>
      Promise.resolve(preparation.requestId === committed ? recorded : undefined),
    );

    await recordWithdrawalRequests({ db: app.db, ledger }, onError);

    expect(await withdrawalSettlementStore.findNextSettlement(app.db, depositPoolId)).toMatchObject({
      outcome: 'queued',
      requests: [{ preparation: { requestId: committed }, allocations: recorded }],
    });
    const retired = await app.db
      .selectFrom('withdrawal_requests')
      .select(['confirmation', 'confirm_after'])
      .where('id', '=', unsigned)
      .executeTakeFirstOrThrow();
    expect(retired).toEqual({ confirmation: null, confirm_after: null });
    expect(onError).not.toHaveBeenCalled();
  });
});
