import { describe, expect, it, vi } from 'vitest';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('settlement engine', () => {
  const app = useOnboardingApp();

  it('passes the stored requests to the ledger and persists the attempt’s rejection result', async () => {
    const requests = [{ reference: 'first' }, { reference: 'second' }];
    const result = { reason: 'expired' };
    const pending = { outcome: 'open', requests, commandId: 'command', operator: 'operator', beginOffset: 5 } as const;
    const store = {
      listUnsettledPools: () => Promise.resolve([{ poolId: 'pool' }]),
      findNextSettlement: () => Promise.resolve(pending),
      insertSettlement: () => Promise.resolve(),
      saveSettlementOffset: () => Promise.resolve(),
      saveSettlementResult: vi.fn(() => Promise.resolve()),
      deferRequests: () => Promise.resolve([]),
    };
    const ledger = {
      loadOperator: () => Promise.resolve('operator'),
      loadLedgerEnd: () => Promise.resolve(5),
      loadSettlementDryRun: vi.fn(() => Promise.resolve(() => [])),
      findSettlement: () => Promise.resolve({ outcome: 'absent', end: 5 } as const),
      submitSettlement: vi.fn(() => Promise.resolve({ outcome: 'rejected', ledgerOffset: 5, result } as const)),
    };
    const onError = vi.fn();
    const engine = createSettlementEngine(app.db, store, ledger, onError);
    await engine.poll();
    await engine.drain();

    const attempt = { requests, poolId: 'pool', commandId: 'command', operator: 'operator', beginOffset: 5 };
    expect(ledger.submitSettlement).toHaveBeenCalledExactlyOnceWith(attempt);
    expect(ledger.loadSettlementDryRun).not.toHaveBeenCalled();
    expect(store.saveSettlementResult).toHaveBeenCalledExactlyOnceWith(expect.anything(), attempt, result);
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits twice as long after each failed pass of a pool and resumes its open attempt', async () => {
    const pending = {
      outcome: 'open',
      requests: [{}],
      commandId: 'command',
      operator: 'operator',
      beginOffset: 5,
    } as const;
    const store = {
      listUnsettledPools: () => Promise.resolve([{ poolId: 'pool' }]),
      findNextSettlement: () => Promise.resolve(pending),
      insertSettlement: () => Promise.resolve(),
      saveSettlementOffset: () => Promise.resolve(),
      saveSettlementResult: () => Promise.resolve(),
    };
    const ledger = {
      loadOperator: () => Promise.resolve('operator'),
      loadLedgerEnd: () => Promise.resolve(5),
      findSettlement: () => Promise.resolve({ outcome: 'absent', end: 5 } as const),
      submitSettlement: vi
        .fn<() => Promise<{ outcome: 'submitted' }>>()
        .mockRejectedValue(new Error('Participant unavailable')),
    };
    const onError = vi.fn();
    const engine = createSettlementEngine(app.db, store, ledger, onError);
    const start = Date.now();
    const now = vi.spyOn(Date, 'now');
    /** Polls once at this many milliseconds after the start and returns how many submissions ran so far. */
    async function pollAt(elapsedMs: number) {
      now.mockReturnValue(start + elapsedMs);
      await engine.poll();
      await engine.drain();
      return ledger.submitSettlement.mock.calls.length;
    }

    const submissions = [];
    for (const elapsedMs of [0, 999, 1_000, 2_999, 3_000]) submissions.push(await pollAt(elapsedMs));
    ledger.submitSettlement.mockResolvedValueOnce({ outcome: 'submitted' });
    submissions.push(await pollAt(7_000), await pollAt(7_000));
    expect(submissions).toEqual([1, 1, 2, 2, 3, 4, 5]);
    expect(onError).toHaveBeenCalledTimes(4);
  });
});
