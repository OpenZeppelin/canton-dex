import { randomUUID } from 'node:crypto';
import type { HistoryScan } from '../canton/history.js';
import type { Db } from '../platform/database.js';
import { runWithSettlementPoolLock } from './store.js';

/** One command ID under which the operator settles up to a ledger-capped number of requests of one pool. */
export interface SettlementAttempt<Request> {
  poolId: string;
  /** In arrival order, the order the ledger settles them in. */
  requests: readonly Request[];
  operator: string;
  commandId: string;
  beginOffset: number;
}

/**
 * Return `rejected` only when ledger evidence rules out a commit after `ledgerOffset`.
 * Throw on other failures so the engine can check history before retrying the same command ID.
 */
export type SettlementSubmission<Result> =
  | { outcome: 'submitted' }
  | { outcome: 'rejected'; ledgerOffset: number; result: Result };

export interface SettlementLedger<Request, Result> {
  loadOperator(): Promise<string>;
  loadLedgerEnd(): Promise<number>;
  findSettlement(attempt: SettlementAttempt<Request>): Promise<HistoryScan<Result>>;
  submitSettlement(attempt: SettlementAttempt<Request>): Promise<SettlementSubmission<Result>>;
}

interface PendingSettlement<Request> {
  requests: readonly Request[];
  commandId: string | null;
  operator: string | null;
  beginOffset: number | null;
}

export interface SettlementStore<Request, Result> {
  listUnsettledPools(db: Db): Promise<{ poolId: string }[]>;
  findNextSettlement(db: Db, poolId: string): Promise<PendingSettlement<Request> | undefined>;
  insertSettlement(db: Db, attempt: SettlementAttempt<Request>): Promise<void>;
  saveSettlementOffset(db: Db, commandId: string, offset: number): Promise<void>;
  saveSettlementResult(db: Db, attempt: SettlementAttempt<Request>, result: Result): Promise<void>;
}

/** Each poll can start work on new pools while earlier submissions are still in flight. */
export function createSettlementEngine<Request, Result>(
  db: Db,
  store: SettlementStore<Request, Result>,
  ledger: SettlementLedger<Request, Result>,
  onError: (error: unknown) => void,
) {
  async function settleNextRequests(connection: Db, poolId: string) {
    const pending = await store.findNextSettlement(connection, poolId);
    if (!pending) return;
    const attempt: SettlementAttempt<Request> = {
      poolId,
      requests: pending.requests,
      commandId: pending.commandId ?? randomUUID(),
      operator: pending.operator ?? (await ledger.loadOperator()),
      beginOffset: pending.beginOffset ?? (await ledger.loadLedgerEnd()),
    };
    if (pending.commandId === null) await store.insertSettlement(connection, attempt);
    const history = await ledger.findSettlement(attempt);
    if (history.outcome === 'incomplete') return;
    if (history.outcome === 'found') {
      await store.saveSettlementResult(connection, attempt, history.result);
      return;
    }
    if (history.end > attempt.beginOffset) await store.saveSettlementOffset(connection, attempt.commandId, history.end);
    const checked = { ...attempt, beginOffset: history.end };
    const submission = await ledger.submitSettlement(checked);
    const committed = await ledger.findSettlement(checked);
    if (committed.outcome === 'found') {
      await store.saveSettlementResult(connection, attempt, committed.result);
    } else if (
      submission.outcome === 'rejected' &&
      committed.outcome === 'absent' &&
      committed.end >= submission.ledgerOffset
    ) {
      // An earlier submission may have committed before the rejection offset.
      await store.saveSettlementResult(connection, attempt, submission.result);
    }
  }

  const activePools = new Map<string, Promise<void>>();
  let polling: Promise<void> | undefined;

  async function scheduleSettlements() {
    for (const { poolId } of await store.listUnsettledPools(db)) {
      if (activePools.has(poolId)) continue;
      const work = runWithSettlementPoolLock(db, poolId, (connection) => settleNextRequests(connection, poolId))
        .catch(onError)
        .finally(() => activePools.delete(poolId));
      activePools.set(poolId, work);
    }
  }
  return {
    poll() {
      polling ??= scheduleSettlements()
        .catch(onError)
        .finally(() => {
          polling = undefined;
        });
      return polling;
    },
    async drain() {
      await polling;
      await Promise.all(activePools.values());
    },
  };
}
