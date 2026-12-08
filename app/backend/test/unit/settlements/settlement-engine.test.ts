import { describe, expect, it, vi } from 'vitest';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('settlement engine', () => {
  const app = useOnboardingApp();

  it('passes the stored request to the ledger and persists its rejection result', async () => {
    const request = { reference: 'contract' };
    const result = { reason: 'expired' };
    const row = { id: 'one', request, commandId: 'command', operator: 'operator', beginOffset: 5 };
    const store = {
      listUnsettledPools: () => Promise.resolve([{ poolId: 'pool' }]),
      findNextSettlement: () => Promise.resolve(row),
      insertSettlement: () => Promise.resolve(),
      saveSettlementOffset: () => Promise.resolve(),
      saveSettlementResult: vi.fn(() => Promise.resolve()),
    };
    const ledger = {
      loadOperator: () => Promise.resolve('operator'),
      loadLedgerEnd: () => Promise.resolve(5),
      findSettlement: () => Promise.resolve({ outcome: 'absent', end: 5 } as const),
      submitSettlement: vi.fn(() => Promise.resolve({ outcome: 'rejected', ledgerOffset: 5, result } as const)),
    };
    const onError = vi.fn();
    const engine = createSettlementEngine(app.db, store, ledger, onError);
    await engine.poll();
    await engine.drain();

    expect(ledger.submitSettlement).toHaveBeenCalledExactlyOnceWith({
      requests: [request],
      poolId: 'pool',
      commandId: 'command',
      operator: 'operator',
      beginOffset: 5,
    });
    expect(store.saveSettlementResult).toHaveBeenCalledExactlyOnceWith(expect.anything(), row.commandId, result);
    expect(onError).not.toHaveBeenCalled();
  });
});
