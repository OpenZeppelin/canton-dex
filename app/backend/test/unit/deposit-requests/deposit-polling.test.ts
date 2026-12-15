import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { depositPolling } from '../../../src/deposits/deposit-polling.js';
import { depositSettlementLedger } from '../../../src/deposits/settlement-ledger.js';
import { depositSettlementStore } from '../../../src/deposits/store.js';
import { recordDepositRequests } from '../../../src/deposits/workflow.js';
import { returnUnsettledRequestFunds } from '../../../src/liquidity-requests/workflow.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { createUnusedDatabase } from '../../database-fixture.js';

vi.mock(import('../../../src/deposits/deposit-ledger.js'));
vi.mock(import('../../../src/deposits/settlement-ledger.js'));
vi.mock(import('../../../src/deposits/workflow.js'));
// The kind's workflow module builds its use cases with the shared factory when it loads.
vi.mock(import('../../../src/liquidity-requests/workflow.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  returnUnsettledRequestFunds: vi.fn(),
}));
vi.mock(import('../../../src/settlements/settlement-engine.js'));

const db = createUnusedDatabase();
const settlementDb = createUnusedDatabase();
const engine = { poll: vi.fn<() => Promise<void>>(), drain: vi.fn<() => Promise<void>>() };
const record = vi.mocked(recordDepositRequests);
const returnFunds = vi.mocked(returnUnsettledRequestFunds);
const log = { error: vi.fn() };
const hasOtherReady = vi.fn(() => Promise.resolve(false));
const start = () => depositPolling.start({ db, settlementDb, log }, hasOtherReady);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(createSettlementEngine).mockReturnValue(engine);
  engine.poll.mockResolvedValue(undefined);
  engine.drain.mockResolvedValue(undefined);
  record.mockResolvedValue(undefined);
  returnFunds.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('settles on the settlement database on its turn and runs every pass at start and every second until stopped', async () => {
  const stop = start();
  expect(createSettlementEngine).toHaveBeenCalledExactlyOnceWith(
    settlementDb,
    { ...depositSettlementStore, findNextSettlement: expect.any(Function) as unknown },
    depositSettlementLedger,
    expect.any(Function),
  );
  expect(record).toHaveBeenCalledExactlyOnceWith({ db, ledger: expect.anything() as object }, expect.any(Function));
  expect(returnFunds).toHaveBeenCalledExactlyOnceWith(db, 'deposit', depositSettlementLedger, expect.any(Function));
  await vi.advanceTimersByTimeAsync(1_000);
  const countPasses = () => [engine.poll, record, returnFunds].map(({ mock }) => mock.calls.length);
  expect(countPasses()).toEqual([2, 2, 2]);

  await stop();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(countPasses()).toEqual([2, 2, 2]);
  expect(engine.drain).toHaveBeenCalledOnce();
});

it('keeps settling while one slow recording pass runs, and waits for that pass on stop', async () => {
  const slowPass = Promise.withResolvers<undefined>();
  record.mockReturnValueOnce(slowPass.promise);
  const stop = start();
  await vi.advanceTimersByTimeAsync(3_000);
  expect([engine.poll.mock.calls.length, record.mock.calls.length]).toEqual([4, 1]);

  let stopped = false;
  const stopping = stop().then(() => {
    stopped = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(false);
  slowPass.resolve(undefined);
  await stopping;
  expect(record).toHaveBeenCalledOnce();
});

it('logs a failed recording pass and starts the next one', async () => {
  const error = new Error('Database unavailable');
  record.mockRejectedValueOnce(error);
  const stop = start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    { err: error, kind: 'deposit', requestId: undefined },
    'Recording liquidity requests failed',
  );
  expect(record).toHaveBeenCalledTimes(2);
  await stop();
});

it('logs a failed fund return pass and starts the next one', async () => {
  const error = new Error('Database unavailable');
  returnFunds.mockRejectedValueOnce(error);
  const stop = start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    { err: error, kind: 'deposit', requestId: undefined },
    'Returning liquidity request funds failed',
  );
  expect(returnFunds).toHaveBeenCalledTimes(2);
  await stop();
});

it('logs settlement failures that the engine reports', () => {
  const stop = start();
  const onSettlementError = vi.mocked(createSettlementEngine).mock.calls[0]?.[3];
  const error = new Error('Canton unavailable');
  onSettlementError?.(error);
  expect(log.error).toHaveBeenCalledExactlyOnceWith({ err: error, kind: 'deposit' }, 'Settlement failed');
  void stop();
});
