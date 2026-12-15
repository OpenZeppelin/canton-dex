import { randomUUID } from 'node:crypto';
import type { HistoryScan } from '../canton/history.js';
import type { Db } from '../platform/database.js';
import type { DryRunSkip } from './dry-run.js';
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

/** A failed submission whose rejection lookup failed too. Neither error is evidence, so the engine retries. */
export const createRejectionLookupError = (submitError: unknown, lookupError: unknown) =>
  new AggregateError([submitError, lookupError], 'The settlement submission and its rejection lookup failed');

export interface SettlementLedger<Request, Result> {
  loadOperator(): Promise<string>;
  loadLedgerEnd(): Promise<number>;
  /**
   * Reads the pool's current state once and returns an off-ledger dry run that lists the skips. Each call continues from
   * the state the requests of earlier calls left.
   */
  loadSettlementDryRun?(
    attempt: SettlementAttempt<Request>,
  ): Promise<(requests: readonly Request[]) => DryRunSkip<Request>[]>;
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
  /**
   * Returns the requests after the last selected one, at most as many as the attempt still has room for, so the attempt
   * keeps the order the queue reloads it in.
   */
  findNextSettlement(
    db: Db,
    poolId: string,
    selected?: readonly Request[],
  ): Promise<PendingSettlement<Request> | undefined>;
  insertSettlement(db: Db, attempt: SettlementAttempt<Request>): Promise<void>;
  saveSettlementOffset(db: Db, commandId: string, offset: number): Promise<void>;
  saveSettlementResult(db: Db, attempt: SettlementAttempt<Request>, result: Result): Promise<void>;
  /**
   * Defers the skipped requests that may still settle later and returns those it deferred, as the objects it was given.
   * The others go to the pool.
   */
  deferRequests?(db: Db, skipped: readonly DryRunSkip<Request>[]): Promise<Request[]>;
}

/** The wait after a settlement pass of a pool throws, doubled after each further failure up to the maximum. */
const PASS_RETRY_MS = 1_000;
const PASS_MAX_RETRY_MS = 60_000;

/**
 * Each poll can start work on new pools while earlier submissions are still in flight. A pool whose pass threw waits
 * out its retry delay; its open attempt stays stored and resumes then.
 */
export function createSettlementEngine<Request, Result>(
  db: Db,
  store: SettlementStore<Request, Result>,
  ledger: SettlementLedger<Request, Result>,
  onError: (error: unknown) => void,
) {
  async function selectRequests(connection: Db, attempt: SettlementAttempt<Request>) {
    // Swaps defer on the ledger result and retry when the price changes.
    if (!ledger.loadSettlementDryRun && !store.deferRequests) return attempt.requests;
    if (!ledger.loadSettlementDryRun || !store.deferRequests)
      throw new Error('Settlement dry runs require both a ledger simulation and a deferral store');

    // Refill from later requests only, so a restart reloads the attempt in the order it was sent. The dry run
    // checks the new requests from the state the selected ones leave.
    const dryRun = await ledger.loadSettlementDryRun(attempt);
    const selected: Request[] = [];
    let next = attempt.requests;
    while (next.length > 0) {
      const deferred = await store.deferRequests(connection, dryRun(next));
      selected.push(...next.filter((request) => !deferred.includes(request)));
      next =
        deferred.length > 0
          ? ((await store.findNextSettlement(connection, attempt.poolId, selected))?.requests ?? [])
          : [];
    }
    return selected;
  }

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
    if (pending.commandId === null) {
      // An open attempt may already be on the ledger, so only a new one can change its requests.
      attempt.requests = await selectRequests(connection, attempt);
      if (attempt.requests.length === 0) return;
      await store.insertSettlement(connection, attempt);
    }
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
  const failedPools = new Map<string, { failures: number; retryAt: number }>();
  let polling: Promise<void> | undefined;

  async function scheduleSettlements() {
    for (const { poolId } of await store.listUnsettledPools(db)) {
      if (activePools.has(poolId) || (failedPools.get(poolId)?.retryAt ?? 0) > Date.now()) continue;
      const work = runWithSettlementPoolLock(db, poolId, (connection) => settleNextRequests(connection, poolId))
        .then(
          () => {
            failedPools.delete(poolId);
          },
          (error: unknown) => {
            onError(error);
            const failures = (failedPools.get(poolId)?.failures ?? 0) + 1;
            const delayMs = Math.min(PASS_RETRY_MS * 2 ** (failures - 1), PASS_MAX_RETRY_MS);
            failedPools.set(poolId, { failures, retryAt: Date.now() + delayMs });
          },
        )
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
