import { describe, expect, it, vi } from 'vitest';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('settlement engine', () => {
  const app = useOnboardingApp();

  it('passes the stored requests to the ledger and persists the attempt’s rejection result', async () => {
    const requests = [{ reference: 'first' }, { reference: 'second' }];
    const result = { reason: 'expired' };
    const pending = { requests, commandId: 'command', operator: 'operator', beginOffset: 5 };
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
});
