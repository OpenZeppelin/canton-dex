import { afterEach, expect, it, vi } from 'vitest';
import { returnUnsettledRequestFunds } from '../../../src/liquidity-requests/workflow.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { withdrawalSettlementLedger } from '../../../src/withdrawals/settlement-ledger.js';
import { withdrawalSettlementStore } from '../../../src/withdrawals/store.js';
import { withdrawalPolling } from '../../../src/withdrawals/withdrawal-polling.js';
import { recordWithdrawalRequests } from '../../../src/withdrawals/workflow.js';
import { createUnusedDatabase } from '../../database-fixture.js';

// The kind's workflow module builds its use cases with the shared factory when it loads.
vi.mock(import('../../../src/liquidity-requests/workflow.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  returnUnsettledRequestFunds: vi.fn(),
}));
vi.mock(import('../../../src/settlements/settlement-engine.js'));
vi.mock(import('../../../src/withdrawals/settlement-ledger.js'));
vi.mock(import('../../../src/withdrawals/withdrawal-ledger.js'));
vi.mock(import('../../../src/withdrawals/workflow.js'));

afterEach(() => {
  vi.clearAllMocks();
});

it('settles withdrawals on the settlement database, records those Canton recorded, returns funds and logs failures by kind', async () => {
  const engine = { poll: vi.fn(() => Promise.resolve()), drain: vi.fn(() => Promise.resolve()) };
  vi.mocked(createSettlementEngine).mockReturnValue(engine);
  const error = new Error('Canton unavailable');
  vi.mocked(recordWithdrawalRequests).mockRejectedValue(error);
  vi.mocked(returnUnsettledRequestFunds).mockResolvedValue(undefined);
  const [db, settlementDb] = [createUnusedDatabase(), createUnusedDatabase()];
  const log = { error: vi.fn() };

  const stop = withdrawalPolling.start({ db, settlementDb, log }, () => Promise.resolve(false));
  await stop();

  expect(createSettlementEngine).toHaveBeenCalledExactlyOnceWith(
    settlementDb,
    { ...withdrawalSettlementStore, findNextSettlement: expect.any(Function) as unknown },
    withdrawalSettlementLedger,
    expect.any(Function),
  );
  expect(recordWithdrawalRequests).toHaveBeenCalledExactlyOnceWith(
    { db, ledger: expect.anything() as object },
    expect.any(Function),
  );
  expect(returnUnsettledRequestFunds).toHaveBeenCalledExactlyOnceWith(
    db,
    'withdrawal',
    withdrawalSettlementLedger,
    expect.any(Function),
  );
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    { err: error, kind: 'withdrawal', requestId: undefined },
    'Recording liquidity requests failed',
  );
});
