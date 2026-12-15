import type {
  CancelReason,
  LiquidityRequestKind,
  LiquidityRequestListQuery,
  LiquidityRequestPage,
  LiquidityRequestResult,
  LiquidityRequestState,
  LiquidityRequestSummary,
  PoolSummary,
} from '@canton-dex/shared';
import { sql, type Insertable, type NotNull, type Selectable } from 'kysely';
import type {
  ClosedSettlementAttempt,
  Database,
  Db,
  RecordedLiquidityRequest,
  RequestSettlementResult,
  StoredRequestPreparations,
  UnsettledRequestResult,
} from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import type { SettlementAttempt, SettlementStore } from '../settlements/settlement-engine.js';
import {
  deferSkippedRequests,
  insertSettlement,
  isRetryDue,
  saveSettlementOffset,
  saveSettlementResult,
} from '../settlements/store.js';
import { isPoolRunning } from '../venue/store.js';
import { getRequestDeadline } from './helpers.js';
import type { SettlementRequest } from './settlement-ledger.js';

const PAGE_SIZE = 25;

/** The table of each request kind. Both have the columns a page orders and searches by, and those of settlement. */
export const requestTables = { deposit: 'deposit_requests', withdrawal: 'withdrawal_requests' } as const;

type LiquidityRequestTable = (typeof requestTables)[LiquidityRequestKind];

const recordedColumn = sql<boolean>`confirmation is not null`.as('recorded');

/** Whose request a row is, what was prepared for it and whether Canton recorded it. */
const selectPreparationColumns = <K extends LiquidityRequestKind>() =>
  [
    'trader_account_id as traderAccountId',
    sql<StoredRequestPreparations[K]>`preparation`.as('stored'),
    recordedColumn,
  ] as const;

export function findRequestPreparation<K extends LiquidityRequestKind>(db: Db, kind: K, requestId: string) {
  const table: LiquidityRequestTable = requestTables[kind];
  return db.selectFrom(table).select(selectPreparationColumns<K>()).where('id', '=', requestId).executeTakeFirst();
}

/** The columns of a kind's table that its quote fills. */
type QuoteColumns<K extends LiquidityRequestKind> = Omit<
  Insertable<Database[(typeof requestTables)[K]]>,
  'id' | 'trader_account_id' | 'pool_id' | 'preparation'
>;

/**
 * Saves the first preparation of the request ID and returns it, also to a concurrent retry of the same trader. Returns
 * nothing when another trader holds the ID.
 */
export function saveRequestPreparation<K extends LiquidityRequestKind>(
  db: Db,
  kind: K,
  traderAccountId: string,
  stored: StoredRequestPreparations[K],
  quoteColumns: QuoteColumns<K>,
) {
  const table: LiquidityRequestTable = requestTables[kind];
  const { requestId, quote } = stored.preparation;
  return db
    .insertInto(table)
    .values({
      id: requestId,
      trader_account_id: traderAccountId,
      pool_id: quote.input.poolId,
      preparation: JSON.stringify(stored),
      ...quoteColumns,
    })
    .onConflict((conflict) =>
      conflict
        .column('id')
        // Concurrent retries of the same request must receive the first transaction. The update changes nothing,
        // so the row is returned only to the same trader; the workflow compares its quote with the reviewed one.
        .doUpdateSet({ preparation: sql.ref(`${table}.preparation`) })
        .where(`${table}.trader_account_id`, '=', traderAccountId),
    )
    .returning(selectPreparationColumns<K>())
    .executeTakeFirst();
}

/**
 * Whether Canton recorded the request, its stored result, where the return of its funds stands and, until its retry
 * time, why the settlement dry run deferred it. A request past its retry time is queued again.
 */
export const requestStateColumns = [
  recordedColumn,
  'settlement_result as settlementResult',
  sql<boolean>`return_funds_after is not null`.as('returningFunds'),
  'fund_return_failures as fundReturnFailures',
  'deferral_reason as deferralReason',
  sql<string | null>`case when deferred_until > now() then deferred_until end`.as('deferredUntil'),
  'settlement_deferrals as deferrals',
] as const;

export interface RequestStateRow {
  recorded: boolean;
  settlementResult: RequestSettlementResult | null;
  returningFunds: boolean;
  fundReturnFailures: number;
  deferralReason: string | null;
  deferredUntil: string | null;
  deferrals: number;
}

/** The failed fund returns after which the backend gives up and the trader withdraws the funds past the deadline. */
export const FUND_RETURN_MAX_FAILURES = 5;

export const isFundReturnGivenUp = (failures: number) => failures >= FUND_RETURN_MAX_FAILURES;

/** The pool's skip reasons that return funds under another reason than `Limit`, a signed limit the state missed. */
const skipCancelReasons: Partial<Record<string, CancelReason>> = {
  Expired: 'Deadline',
  AccessMismatch: 'Access',
  TermsInvalid: 'Terms',
  AllocationMismatch: 'Terms',
  TraderNotDistinct: 'Terms',
};

export function toCancelReason(result: UnsettledRequestResult): CancelReason {
  if (result.outcome === 'skipped') return skipCancelReasons[result.reason] ?? 'Limit';
  return result.outcome === 'allocation-archived' ? 'Terms' : 'Access';
}

function toRequestResult({
  settlementResult,
  returningFunds,
  fundReturnFailures,
  deferralReason,
  deferredUntil,
  deferrals,
}: RequestStateRow): LiquidityRequestResult {
  if (!settlementResult) {
    if (deferralReason === null || deferredUntil === null) return { outcome: 'queued' };
    return { outcome: 'deferred', cause: deferralReason, deferrals, retryAt: toIsoInstant(deferredUntil) };
  }
  if (settlementResult.outcome === 'settled') {
    const { baseAmount, quoteAmount, lpAmount, settledAt } = settlementResult;
    return { outcome: 'settled', baseAmount, quoteAmount, lpAmount, settledAt };
  }
  let funds: Extract<LiquidityRequestResult, { outcome: 'not-settled' }>['funds'] = 'returned';
  if (returningFunds) funds = 'returning';
  else if (isFundReturnGivenUp(fundReturnFailures)) funds = 'locked';
  const cause = settlementResult.outcome === 'skipped' ? settlementResult.reason : settlementResult.outcome;
  return { outcome: 'not-settled', reason: toCancelReason(settlementResult), cause, funds };
}

export function toRequestState(row: RequestStateRow): LiquidityRequestState {
  return row.recorded ? { status: 'confirmed', result: toRequestResult(row) } : { status: 'pending' };
}

/** The result of a recorded request. */
export async function loadRequestResult(db: Db, kind: LiquidityRequestKind, requestId: string) {
  const row = await db
    .selectFrom(requestTables[kind])
    .select(requestStateColumns)
    .where('id', '=', requestId)
    .executeTakeFirstOrThrow();
  return toRequestResult(row);
}

/** Saves where Canton recorded the request, once. */
export async function saveRecordedRequest(
  db: Db,
  kind: LiquidityRequestKind,
  requestId: string,
  recorded: RecordedLiquidityRequest,
) {
  await db
    .updateTable(requestTables[kind])
    .set({ confirmation: JSON.stringify(recorded) })
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .execute();
}

/** One page of requests, or `invalid-cursor` when the cursor names no request the search and pools show. */
export type RequestPageResult<T extends LiquidityRequestSummary> =
  | ({ outcome: 'page' } & Pick<LiquidityRequestPage<T>, 'items' | 'nextCursor'>)
  | { outcome: 'invalid-cursor' };

/**
 * Reads the requests of the pools, newest first, filtered by a case-insensitive literal search. The table's own
 * columns come from `listItems`, called with the IDs of the page, so each feature reads only what it shows. The two
 * reads share no snapshot; a request is never deleted, so every ID of the page still has its row.
 */
export async function loadRequestPage<T extends LiquidityRequestSummary>(
  db: Db,
  kind: LiquidityRequestKind,
  pools: readonly PoolSummary[],
  { cursor, search }: LiquidityRequestListQuery,
  listItems: (requestIds: readonly string[]) => Promise<T[]>,
): Promise<RequestPageResult<T>> {
  if (pools.length === 0)
    return cursor ? { outcome: 'invalid-cursor' } : { outcome: 'page', items: [], nextCursor: null };
  let requests = db.selectFrom(requestTables[kind]).where(
    'pool_id',
    'in',
    pools.map(({ poolId }) => poolId),
  );

  const term = search?.trim().toLowerCase();
  if (term) {
    const matchingPoolIds = pools.filter(({ name }) => name.toLowerCase().includes(term)).map(({ poolId }) => poolId);
    requests = requests.where((eb) => {
      const matches = (['id', 'trader_account_id', 'pool_id'] as const).map(
        (column) => sql<boolean>`strpos(lower(${eb.ref(column)}::text), ${term}) > 0`,
      );
      return eb.or(matchingPoolIds.length ? [...matches, eb('pool_id', 'in', matchingPoolIds)] : matches);
    });
  }

  if (cursor) {
    const boundary = await requests.select(['id', 'created_at']).where('id', '=', cursor).executeTakeFirst();
    if (!boundary) return { outcome: 'invalid-cursor' };
    // The timestamp bound lets the index skip newer rows before applying the ID tie-breaker.
    requests = requests
      .where('created_at', '<=', boundary.created_at)
      .where((eb) => eb.or([eb('created_at', '<', boundary.created_at), eb('id', '>', boundary.id)]));
  }

  const rows = await requests
    .select('id')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'asc')
    .limit(PAGE_SIZE + 1)
    .execute();
  const requestIds = rows.slice(0, PAGE_SIZE).map(({ id }) => id);
  const items = new Map((requestIds.length ? await listItems(requestIds) : []).map((item) => [item.requestId, item]));
  return {
    outcome: 'page',
    items: requestIds.flatMap((id) => items.get(id) ?? []),
    nextCursor: rows.length > PAGE_SIZE ? (requestIds.at(-1) ?? null) : null,
  };
}

/**
 * Takes the unrecorded requests whose check is due, with the failed checks since the last one that ran, and postpones
 * their next check by `retryDelayMs`, so ledger reads can run outside the database lock.
 */
export async function takeUnrecordedRequests<K extends LiquidityRequestKind>(
  db: Db,
  kind: K,
  limit: number,
  retryDelayMs: number,
) {
  const table: LiquidityRequestTable = requestTables[kind];
  return db
    .with('due', (db) =>
      db
        .selectFrom(table)
        .select('id')
        .where('confirmation', 'is', null)
        .where('confirm_after', '<=', sql<string>`now()`)
        .orderBy('confirm_after')
        .orderBy('id')
        .limit(limit)
        .forUpdate()
        .skipLocked(),
    )
    .updateTable(table)
    .set({ confirm_after: sql<string>`now() + ${retryDelayMs} * interval '1 millisecond'` })
    .where('id', 'in', (eb) => eb.selectFrom('due').select('due.id'))
    .returning([sql<StoredRequestPreparations[K]>`preparation`.as('stored'), 'record_check_failures as failures'])
    .execute();
}

/** Counts a failed check of the unrecorded request and postpones its next check by `retryDelayMs`. */
export async function saveRecordCheckFailure(
  db: Db,
  kind: LiquidityRequestKind,
  requestId: string,
  retryDelayMs: number,
) {
  await db
    .updateTable(requestTables[kind])
    .set((eb) => ({
      record_check_failures: eb('record_check_failures', '+', 1),
      confirm_after: sql<string>`now() + ${retryDelayMs} * interval '1 millisecond'`,
    }))
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .where('confirm_after', 'is not', null)
    .execute();
}

/** Resets the failed checks of the request after a check that ran. */
export async function clearRecordCheckFailures(db: Db, kind: LiquidityRequestKind, requestId: string) {
  await db.updateTable(requestTables[kind]).set({ record_check_failures: 0 }).where('id', '=', requestId).execute();
}

/** Stops checking an unrecorded request after the ledger proves it expired. */
export async function markRequestExpired(db: Db, kind: LiquidityRequestKind, requestId: string) {
  await db
    .updateTable(requestTables[kind])
    .set({ confirm_after: null })
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .execute();
}

/** The columns settlement reads, which every request table has, with the preparation of one kind. */
type SettlementRow<S> = Pick<
  Selectable<Database[LiquidityRequestTable]>,
  'id' | 'pool_id' | 'created_at' | 'confirmation' | 'settlement_id'
> & { preparation: S };

/**
 * The most requests one attempt settles: `maxSettlementBatchSize` in `app/contracts/daml/Pool.daml`. It lives here, not
 * beside the settlement ledger, so that the store loads no ledger module.
 */
export const MAX_SETTLEMENT_ATTEMPT_SIZE = 20;

/** A recorded request of the kind as its settlement ledger submits it. */
export type KindSettlementRequest<K extends LiquidityRequestKind> = SettlementRequest<
  StoredRequestPreparations[K]['preparation']['quote']
>;

/**
 * The recorded requests of one kind that the settlement engine takes, per pool in arrival order across kinds and at
 * most `MAX_SETTLEMENT_ATTEMPT_SIZE` per attempt. An open attempt of either kind holds back every other request of its
 * pool until its result is saved.
 */
export function createSettlementStore<K extends LiquidityRequestKind>(
  kind: K,
): Required<SettlementStore<KindSettlementRequest<K>, ClosedSettlementAttempt>> {
  type Attempt = SettlementAttempt<KindSettlementRequest<K>>;
  const table: LiquidityRequestTable = requestTables[kind];
  const requests = sql<SettlementRow<StoredRequestPreparations[K]>>`${sql.table(table)}`.as('r');
  const otherTables = Object.values(requestTables).filter((other) => other !== table);

  function selectUnsettledRequests(db: Db) {
    return (
      db
        .selectFrom(requests)
        .leftJoin('settlements as s', (join) => join.onRef('s.pool_id', '=', 'r.pool_id').on('s.result', 'is', null))
        .where('r.confirmation', 'is not', null)
        .where(isPoolRunning('r'))
        // An open attempt keeps all its requests; without one, a deferred request waits for its retry time.
        .where((eb) => eb.or([eb('s.command_id', 'is not', null), isRetryDue('r')]))
        // With an open attempt, resume its request. With none, both IDs must be null.
        .whereRef('r.settlement_id', 'is not distinct from', 's.command_id')
        // Without one, an older recorded request of another kind settles first.
        .where((eb) =>
          eb.or([
            eb('s.command_id', 'is not', null),
            eb.and(
              otherTables.map((other) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom(sql<SettlementRow<unknown>>`${sql.table(other)}`.as('o'))
                      .select('o.id')
                      .whereRef('o.pool_id', '=', 'r.pool_id')
                      .where('o.confirmation', 'is not', null)
                      .where('o.settlement_id', 'is', null)
                      .where(isRetryDue('o'))
                      .where(sql<boolean>`(o.created_at, o.id) < (r.created_at, r.id)`),
                  ),
                ),
              ),
            ),
          ]),
        )
    );
  }

  /**
   * The open attempt of the pool with its requests, or the next requests of the queue without one. After selected
   * requests, only later ones, so the attempt keeps the order the queue reloads it in.
   */
  async function findNextSettlement(db: Db, poolId: string, selected: readonly KindSettlementRequest<K>[] = []) {
    const lastSelectedId = selected.at(-1)?.preparation.requestId;
    const rows = await selectUnsettledRequests(db)
      .select(['r.preparation', 'r.confirmation', 's.command_id', 's.operator_party', 's.begin_offset'])
      .where('r.pool_id', '=', poolId)
      // Compared in the database, which keeps the microseconds of `created_at`.
      .$if(lastSelectedId !== undefined, (query) =>
        query.where(
          sql<boolean>`(r.created_at, r.id) > (select created_at, id from ${sql.table(table)} where id = ${lastSelectedId})`,
        ),
      )
      .orderBy('r.created_at')
      .orderBy('r.id')
      .limit(MAX_SETTLEMENT_ATTEMPT_SIZE - selected.length)
      .$narrowType<{ confirmation: NotNull }>()
      .execute();
    const [first] = rows;
    if (!first) return undefined;
    return {
      requests: rows.map(({ preparation: { preparation, settlementId }, confirmation }) => ({
        preparation,
        settlementId,
        allocations: confirmation,
      })),
      commandId: first.command_id,
      operator: first.operator_party,
      beginOffset: first.begin_offset === null ? null : Number(first.begin_offset),
    };
  }

  /** Opens the attempt and links its requests, or neither when another attempt took one of them. */
  async function insertRequestSettlement(db: Db, attempt: Attempt) {
    const requestIds = attempt.requests.map(({ preparation }) => preparation.requestId);
    await db.transaction().execute(async (trx) => {
      await insertSettlement(trx, kind, attempt);
      const linked = await trx
        .updateTable(table)
        .set({ settlement_id: attempt.commandId })
        .where('id', 'in', requestIds)
        .where('pool_id', '=', attempt.poolId)
        .where('confirmation', 'is not', null)
        .where('settlement_id', 'is', null)
        .returning('id')
        .execute();
      if (linked.length !== requestIds.length) throw new Error('A request of the attempt is already settling');
    });
  }

  /**
   * Closes the attempt and saves each request's result, with the funds of each one that did not settle due to return. A
   * rejected attempt returns the requests without a result to the queue; a committed attempt has one for every request.
   */
  async function saveRequestSettlementResult(
    db: Db,
    attempt: Attempt,
    { requestResults, ...result }: ClosedSettlementAttempt,
  ) {
    await db.transaction().execute(async (trx) => {
      await saveSettlementResult(trx, attempt.commandId, result);
      for (const { preparation } of attempt.requests) {
        const requestResult: RequestSettlementResult | undefined = requestResults[preparation.requestId];
        if (!requestResult && result.outcome === 'committed')
          throw new Error('The committed settlement has no result for one of its requests');
        await trx
          .updateTable(table)
          .set(
            requestResult
              ? {
                  settlement_result: JSON.stringify(requestResult),
                  return_funds_after: requestResult.outcome === 'settled' ? null : sql<string>`now()`,
                }
              : { settlement_id: null, settlement_result: null },
          )
          .where('id', '=', preparation.requestId)
          .where('settlement_id', '=', attempt.commandId)
          .execute();
      }
    });
  }

  return {
    listUnsettledPools: (db) => selectUnsettledRequests(db).select('r.pool_id as poolId').distinct().execute(),
    findNextSettlement,
    insertSettlement: insertRequestSettlement,
    saveSettlementOffset,
    saveSettlementResult: saveRequestSettlementResult,
    deferRequests: (db, skipped) =>
      deferSkippedRequests(db, table, skipped, (request) => ({
        requestId: request.preparation.requestId,
        deadline: getRequestDeadline(request),
      })),
  };
}

/** A request that closed without settling and may still lock the trader's funds. */
export interface UnreturnedRequest<K extends LiquidityRequestKind> {
  poolId: string;
  result: UnsettledRequestResult;
  request: KindSettlementRequest<K>;
  /** How many returns of the request failed before this one. */
  failures: number;
}

/**
 * Takes the requests of the kind whose funds are due to return and holds them for `leaseMs`, so ledger commands run
 * outside the database lock and no other pass takes a request while its return runs.
 */
export async function takeUnreturnedRequests<K extends LiquidityRequestKind>(
  db: Db,
  kind: K,
  limit: number,
  leaseMs: number,
): Promise<UnreturnedRequest<K>[]> {
  const table: LiquidityRequestTable = requestTables[kind];
  const rows = await db
    .with('due', (db) =>
      db
        .selectFrom(table)
        .select('id')
        .where('return_funds_after', '<=', sql<string>`now()`)
        .where(isPoolRunning(table))
        .orderBy('return_funds_after')
        .orderBy('id')
        .limit(limit)
        .forUpdate()
        .skipLocked(),
    )
    .updateTable(table)
    .set({ return_funds_after: sql<string>`now() + ${leaseMs} * interval '1 millisecond'` })
    .where('id', 'in', (eb) => eb.selectFrom('due').select('due.id'))
    .returning([
      'pool_id as poolId',
      'fund_return_failures as failures',
      sql<StoredRequestPreparations[K]>`preparation`.as('stored'),
      'confirmation',
      sql<UnsettledRequestResult>`settlement_result`.as('result'),
    ])
    .$narrowType<{ confirmation: NotNull }>()
    .execute();
  return rows.map(({ poolId, stored: { preparation, settlementId }, confirmation, result, failures }) => ({
    poolId,
    result,
    request: { preparation, settlementId, allocations: confirmation },
    failures,
  }));
}

/** Stops returning the request's funds once none is locked. */
export async function saveFundsReturned(db: Db, kind: LiquidityRequestKind, requestId: string) {
  await db.updateTable(requestTables[kind]).set({ return_funds_after: null }).where('id', '=', requestId).execute();
}

/** Counts a failed return of the request's funds and retries it after `retryDelayMs`, or gives it up without one. */
export async function saveFundReturnFailure(
  db: Db,
  kind: LiquidityRequestKind,
  requestId: string,
  retryDelayMs: number | undefined,
) {
  await db
    .updateTable(requestTables[kind])
    .set((eb) => ({
      fund_return_failures: eb('fund_return_failures', '+', 1),
      return_funds_after:
        retryDelayMs === undefined ? null : sql<string>`now() + ${retryDelayMs} * interval '1 millisecond'`,
    }))
    .where('id', '=', requestId)
    .execute();
}
