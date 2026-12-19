import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SwapSettlementResult } from '../../../src/platform/database.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { findGrantRejection } from '../../../src/settlements/settlement-ledger.js';
import { loadSwapSettlementState, swapSettlementLedger } from '../../../src/swaps/settlement-ledger.js';
import { swapSettlementStore } from '../../../src/swaps/settlement-store.js';
import * as pools from '../../../src/venue/pools.js';
import { savePoolPause } from '../../../src/venue/store.js';
import { depositPoolId } from '../../deposit-fixture.js';
import { createPastDeadline } from '../../settlement-fixture.js';
import { createSwapRequestRow, createSwapTerms, pauseSwapPool } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/settlements/settlement-ledger.js'), { spy: true });
vi.mock(import('../../../src/swaps/settlement-ledger.js'), { spy: true });

const ledger = vi.mocked(swapSettlementLedger);
const loadState = vi.mocked(loadSwapSettlementState);
const settled = {
  outcome: 'settled',
  receiptCid: 'receipt',
  stateCid: 'successor',
  updateId: 'fill',
  amountOut: '3',
} as const;
const returned = { outcome: 'returned', updateId: 'cancel' } as const;
const deferred = (stateCid: string, configCid = 'config'): SwapSettlementResult => ({
  outcome: 'skipped',
  reason: 'BelowMinOut',
  stateCid,
  configCid,
  updateId: 'skip-' + stateCid + '-' + configCid,
});

describe.skipIf(!hasDatabase)('swap settlement queue', () => {
  const app = useOnboardingApp();
  const onError = vi.fn();

  beforeEach(async () => {
    vi.resetAllMocks();
    vi.spyOn(pools, 'loadVenueDvv').mockResolvedValue('dvv');
    vi.mocked(findGrantRejection).mockResolvedValue(undefined);
    ledger.loadOperator.mockResolvedValue('operator');
    ledger.loadLedgerEnd.mockResolvedValue(100);
    ledger.loadSettlementDryRun.mockResolvedValue(() => []);
    await app.db.deleteFrom('swap_requests').execute();
    await app.db.deleteFrom('settlements').execute();
    await app.db.deleteFrom('swap_history_cursors').execute();
  });

  async function recordSwap(
    offset: number,
    nodeId = 0,
    settlementDeadline = new Date(Date.now() + 300_000).toISOString(),
  ) {
    const request = createSwapRequestRow(createSwapTerms({ settlementDeadline }), 'trader');
    await app.db
      .insertInto('swap_requests')
      .values({ ...request, ledger_offset: String(offset), node_id: nodeId })
      .execute();
    return request.input_allocation;
  }

  async function checkpoint(offset: number) {
    await app.db
      .insertInto('swap_history_cursors')
      .values({ dvv: 'dvv', ledger_offset: String(offset) })
      .onConflict((c) => c.column('dvv').doUpdateSet({ ledger_offset: String(offset) }))
      .execute();
  }

  async function poll(result?: SwapSettlementResult) {
    ledger.submitSettlement.mockClear();
    ledger.findSettlement.mockImplementation(({ beginOffset }) =>
      Promise.resolve({ outcome: 'absent', end: beginOffset }),
    );
    ledger.submitSettlement.mockImplementation(({ beginOffset }) => {
      if (result)
        ledger.findSettlement.mockResolvedValueOnce({
          outcome: 'found',
          end: beginOffset + 1,
          result,
        });
      return Promise.resolve({ outcome: 'submitted' });
    });
    const engine = createSettlementEngine(app.db, swapSettlementStore, ledger, onError);
    await engine.poll();
    await engine.drain();
    expect(onError).not.toHaveBeenCalled();
    return ledger.submitSettlement.mock.lastCall?.[0];
  }

  it.each([
    ['settlement', undefined, null, settled],
    ['cancellation', '2020-01-01T00:00:00Z', 'Deadline', returned],
  ] as const)(
    'waits for the pool to resume before starting or retrying a swap %s',
    async (_, deadline, cancelReason, result) => {
      const inputAllocation = await recordSwap(1, 0, deadline);
      await checkpoint(1);
      await pauseSwapPool(app.db);
      expect(await swapSettlementStore.listUnsettledPools(app.db)).toEqual([]);
      expect(await swapSettlementStore.findNextSettlement(app.db, depositPoolId)).toBeUndefined();

      const resume = () => savePoolPause(app.db, { poolId: depositPoolId, paused: false });
      await resume();
      const attempt = await poll();
      expect(attempt?.requests[0]).toMatchObject({ inputAllocation, cancelReason });
      await pauseSwapPool(app.db);
      expect(await poll()).toBeUndefined();
      await resume();
      expect(await poll(result)).toEqual(attempt);
    },
  );

  it('takes the FIFO head once the cursor covers it', async () => {
    const third = await recordSwap(3);
    const second = await recordSwap(2, 1);
    const first = await recordSwap(2);
    await checkpoint(1);
    expect(await poll(settled)).toBeUndefined();

    await checkpoint(2);
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(first);
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(second);
    expect(await poll(settled)).toBeUndefined();

    await checkpoint(3);
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(third);
    expect(await poll(settled)).toBeUndefined();
  });

  it('defers a swap until its retry time and settles the next swap in the same pass', async () => {
    const first = await recordSwap(1);
    const next = await recordSwap(2);
    await checkpoint(2);
    ledger.loadSettlementDryRun.mockResolvedValueOnce((requests) =>
      requests.filter((r) => r.inputAllocation === first).map((request) => ({ request, reason: 'BelowMinOut' })),
    );

    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(next);
    expect(ledger.loadSettlementDryRun).toHaveBeenCalledOnce();
    expect(await poll()).toBeUndefined();
    const waiting = await app.db
      .updateTable('swap_requests')
      .set({ deferred_until: createPastDeadline() })
      .where('input_allocation', '=', first)
      .returning(['settlement_id', 'deferral_reason', 'settlement_deferrals'])
      .executeTakeFirstOrThrow();
    expect(waiting).toEqual({ settlement_id: null, deferral_reason: 'BelowMinOut', settlement_deferrals: 1 });
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(first);
  });

  it('retries only when state or configuration changes and returns both allocations after three deferrals', async () => {
    const inputAllocation = await recordSwap(1);
    await checkpoint(1);

    expect((await poll(deferred('state-1')))?.requests[0]?.cancelReason).toBeNull();
    loadState.mockResolvedValue({ stateCid: 'state-1', configCid: 'config' });
    expect(await poll()).toBeUndefined();
    loadState.mockResolvedValue({ stateCid: 'state-1', configCid: 'new-config' });
    ledger.loadSettlementDryRun.mockResolvedValueOnce((requests) =>
      requests.map((request) => ({ request, reason: 'BelowMinOut' })),
    );
    expect((await poll(deferred('state-1', 'new-config')))?.requests[0]?.cancelReason).toBeNull();
    loadState.mockResolvedValue({ stateCid: 'state-2', configCid: 'new-config' });
    expect((await poll(deferred('state-2', 'new-config')))?.requests[0]?.cancelReason).toBeNull();

    const cancel = await poll();
    expect(cancel?.requests[0]?.cancelReason).toBe('Limit');
    expect(await poll(returned)).toEqual(cancel);
    expect(await poll()).toBeUndefined();

    const attempts = await app.db
      .selectFrom('settlements')
      .select(['result', 'swap_input_allocation'])
      .orderBy('created_at')
      .execute();
    expect(attempts).toEqual(
      [deferred('state-1'), deferred('state-1', 'new-config'), deferred('state-2', 'new-config'), returned].map(
        (result) => ({
          result,
          swap_input_allocation: inputAllocation,
        }),
      ),
    );
  });

  it('settles the next eligible swap and retries the deferred head first when the pool changes', async () => {
    const head = await recordSwap(1);
    const next = await recordSwap(1, 1);
    await recordSwap(2);
    await checkpoint(2);

    expect((await poll(deferred('state')))?.requests[0]?.inputAllocation).toBe(head);
    loadState.mockResolvedValue({ stateCid: 'state', configCid: 'config' });
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(next);

    loadState.mockResolvedValue({ stateCid: settled.stateCid, configCid: 'config' });
    expect((await poll(settled))?.requests[0]?.inputAllocation).toBe(head);
  });

  it('cancels a later expired swap while the queue head stays deferred', async () => {
    const head = await recordSwap(1);
    await checkpoint(1);
    await poll(deferred('state'));
    loadState.mockResolvedValue({ stateCid: 'state', configCid: 'config' });

    const expired = await recordSwap(2, 0, '2020-01-01T00:00:00Z');
    await checkpoint(2);
    expect((await poll(returned))?.requests[0]).toMatchObject({ inputAllocation: expired, cancelReason: 'Deadline' });
    expect(await poll()).toBeUndefined();

    loadState.mockResolvedValue({ stateCid: 'successor', configCid: 'config' });
    expect((await poll(settled))?.requests[0]).toMatchObject({ inputAllocation: head, cancelReason: null });
  });

  it('returns a deferred swap after its grant is revoked on an unchanged pool', async () => {
    const inputAllocation = await recordSwap(1);
    await checkpoint(1);
    await poll(deferred('state'));
    loadState.mockResolvedValue({ stateCid: 'state', configCid: 'config' });
    vi.mocked(findGrantRejection).mockResolvedValue({
      outcome: 'grant-archived',
      contractId: 'access',
      ledgerOffset: 101,
    });

    expect((await poll(returned))?.requests[0]).toMatchObject({ inputAllocation, cancelReason: 'Access' });
    expect(findGrantRejection).toHaveBeenCalledWith('dvv', 1, 'access');
  });

  async function deferAll(count: number) {
    const waiting = [];
    for (let offset = 1; offset <= count; offset++) waiting.push(await recordSwap(offset));
    await checkpoint(count);
    loadState.mockResolvedValue({ stateCid: 'state', configCid: 'config' });
    for (const inputAllocation of waiting)
      expect((await poll(deferred('state')))?.requests[0]?.inputAllocation).toBe(inputAllocation);
    return waiting;
  }

  it('reads the pool once per pass and skips the waiting swaps without a ledger read each', async () => {
    await deferAll(3);
    const next = await recordSwap(4);
    await checkpoint(4);
    loadState.mockClear();
    vi.mocked(findGrantRejection).mockClear();

    expect((await poll(settled))?.requests[0]).toMatchObject({ inputAllocation: next, cancelReason: null });
    expect(loadState).toHaveBeenCalledOnce();
    expect(findGrantRejection).not.toHaveBeenCalled();
  });

  it('settles a swap until its signed deadline instead of cancelling it within the ledger time tolerance', async () => {
    const inputAllocation = await recordSwap(1, 0, new Date(Date.now() + 30_000).toISOString());
    await checkpoint(1);
    expect((await poll(settled))?.requests[0]).toMatchObject({ inputAllocation, cancelReason: null });
  });

  it('checks one waiting grant per idle pass and returns the revoked one in turn', async () => {
    const [, revoked] = await deferAll(2);
    const rejection = { outcome: 'grant-archived', contractId: 'access', ledgerOffset: 101 } as const;
    vi.mocked(findGrantRejection).mockReset();
    vi.mocked(findGrantRejection).mockImplementation((_dvv, offset) =>
      Promise.resolve(offset === 2 ? rejection : undefined),
    );

    const attempts = [await poll(returned), await poll(returned)].filter(Boolean);
    expect(attempts).toMatchObject([{ requests: [{ inputAllocation: revoked, cancelReason: 'Access' }] }]);
    expect(findGrantRejection).toHaveBeenCalledTimes(2);
  });

  it('resumes the original command after a restart and an observed withdrawal', async () => {
    const inputAllocation = await recordSwap(1);
    await checkpoint(1);
    const attempt = await poll();
    expect(attempt?.requests[0]?.inputAllocation).toBe(inputAllocation);

    await app.db
      .updateTable('swap_requests')
      .set({ input_withdrawal_update_id: 'withdrawal' })
      .where('input_allocation', '=', inputAllocation)
      .execute();
    const inactive = {
      outcome: 'allocation-inactive',
      contractId: inputAllocation,
      ledgerOffset: 101,
    } as const;
    expect(await poll(inactive)).toEqual(attempt);
    expect(await poll()).toBeUndefined();
  });

  it('lets an open liquidity command finish before cancelling an expired swap', async () => {
    const inputAllocation = await recordSwap(1, 0, '2020-01-01T00:00:00Z');
    await checkpoint(1);
    const commandId = randomUUID();
    await app.db
      .insertInto('settlements')
      .values({
        kind: 'deposit',
        command_id: commandId,
        pool_id: depositPoolId,
        operator_party: 'operator',
        begin_offset: '1',
      })
      .execute();
    expect(await poll()).toBeUndefined();

    await app.db
      .updateTable('settlements')
      .set({ result: JSON.stringify(settled) })
      .where('command_id', '=', commandId)
      .execute();
    expect((await poll(returned))?.requests[0]).toMatchObject({
      inputAllocation,
      cancelReason: 'Deadline',
    });
  });
});
