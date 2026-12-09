import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startDepositPolling } from '../../../src/deposit-requests/deposit-polling.js';
import { settlementLedger } from '../../../src/deposit-requests/settlement-ledger.js';
import { depositSettlementStore } from '../../../src/deposit-requests/store.js';
import { confirmLockedDeposits } from '../../../src/deposit-requests/workflow.js';
import type { Database } from '../../../src/platform/database.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';

vi.mock(import('../../../src/deposit-requests/deposit-ledger.js'));
vi.mock(import('../../../src/deposit-requests/settlement-ledger.js'));
vi.mock(import('../../../src/deposit-requests/workflow.js'));
vi.mock(import('../../../src/settlements/settlement-engine.js'));

/** A database handle that never connects: the passes that would use it are mocked. */
function createDetachedDb() {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

const db = createDetachedDb();
const settlementDb = createDetachedDb();
const engine = { poll: vi.fn<() => Promise<void>>(), drain: vi.fn<() => Promise<void>>() };
const confirm = vi.mocked(confirmLockedDeposits);
const log = { error: vi.fn() };
const start = () => startDepositPolling({ db, settlementDb, log });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(createSettlementEngine).mockReturnValue(engine);
  engine.poll.mockResolvedValue(undefined);
  engine.drain.mockResolvedValue(undefined);
  confirm.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('settles on the settlement database and runs both passes at start and every second until stopped', async () => {
  const polling = start();
  expect(createSettlementEngine).toHaveBeenCalledExactlyOnceWith(
    settlementDb,
    depositSettlementStore,
    settlementLedger,
    expect.any(Function),
  );
  expect(confirm).toHaveBeenCalledExactlyOnceWith({ db, ledger: expect.anything() as object }, expect.any(Function));
  await vi.advanceTimersByTimeAsync(1_000);
  expect([engine.poll.mock.calls.length, confirm.mock.calls.length]).toEqual([2, 2]);

  await polling.stop();
  await vi.advanceTimersByTimeAsync(5_000);
  expect([engine.poll.mock.calls.length, confirm.mock.calls.length]).toEqual([2, 2]);
  expect(engine.drain).toHaveBeenCalledOnce();
});

it('keeps settling while one slow confirmation pass runs, and waits for that pass on stop', async () => {
  const slowPass = Promise.withResolvers<undefined>();
  confirm.mockReturnValueOnce(slowPass.promise);
  const polling = start();
  await vi.advanceTimersByTimeAsync(3_000);
  expect([engine.poll.mock.calls.length, confirm.mock.calls.length]).toEqual([4, 1]);

  let stopped = false;
  const stopping = polling.stop().then(() => {
    stopped = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toBe(false);
  slowPass.resolve(undefined);
  await stopping;
  expect(confirm).toHaveBeenCalledOnce();
});

it('logs a failed confirmation pass and starts the next one', async () => {
  const error = new Error('Database unavailable');
  confirm.mockRejectedValueOnce(error);
  const polling = start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(log.error).toHaveBeenCalledExactlyOnceWith(
    { err: error, requestId: undefined },
    'Deposit confirmation failed',
  );
  expect(confirm).toHaveBeenCalledTimes(2);
  await polling.stop();
});

it('logs settlement failures that the engine reports', () => {
  const polling = start();
  const onSettlementError = vi.mocked(createSettlementEngine).mock.calls[0]?.[3];
  const error = new Error('Canton unavailable');
  onSettlementError?.(error);
  expect(log.error).toHaveBeenCalledExactlyOnceWith({ err: error }, 'Deposit settlement failed');
  void polling.stop();
});
