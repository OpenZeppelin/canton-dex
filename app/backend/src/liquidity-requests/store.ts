import type {
  LiquidityRequestKind,
  LiquidityRequestListQuery,
  LiquidityRequestPage,
  LiquidityRequestSummary,
  PoolSummary,
} from '@canton-dex/shared';
import { sql, type NotNull, type Selectable } from 'kysely';
import type {
  Database,
  Db,
  RecordedLiquidityRequest,
  StoredRequestPreparations,
  StoredSettlementResult,
} from '../platform/database.js';
import type { SettlementAttempt, SettlementStore } from '../settlements/settlement-engine.js';
import { insertSettlement, saveSettlementOffset, saveSettlementResult } from '../settlements/store.js';
import type { SettlementRequest } from './settlement-ledger.js';

export const PAGE_SIZE = 25;

export function getRequestSearchMatches(term: string, pools: readonly PoolSummary[], columns: readonly string[]) {
  const matches = columns.map((column) => sql<boolean>`strpos(lower(${sql.ref(column)}::text), ${term}) > 0`);
  const poolIds = pools.filter(({ name }) => name.toLowerCase().includes(term)).map(({ poolId }) => poolId);
  if (poolIds.length) matches.push(sql<boolean>`${sql.ref('pool_id')} in (${sql.join(poolIds)})`);
  return matches;
}

/** The table of each request kind. Both have the columns a page orders and searches by, and those of settlement. */
const requestTables = { deposit: 'deposit_requests', withdrawal: 'withdrawal_requests' } as const;

type LiquidityRequestTable = (typeof requestTables)[LiquidityRequestKind];

/** Whose request a row is, what was prepared for it and whether Canton recorded it. */
export const requestPreparationColumns = [
  'trader_account_id as traderAccountId',
  'preparation as stored',
  sql<boolean>`confirmation is not null`.as('recorded'),
] as const;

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
  if (term)
    requests = requests.where((eb) =>
      eb.or(getRequestSearchMatches(term, pools, ['id', 'trader_account_id', 'pool_id'])),
    );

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
 * Takes the unrecorded requests whose check is due and postpones their next check by `retryDelayMs`, so ledger reads
 * can run outside the database lock.
 */
export async function takeUnrecordedRequests<K extends LiquidityRequestKind>(
  db: Db,
  kind: K,
  limit: number,
  retryDelayMs: number,
) {
  const table: LiquidityRequestTable = requestTables[kind];
  const rows = await db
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
    .returning(sql<StoredRequestPreparations[K]>`preparation`.as('preparation'))
    .execute();
  return rows.map(({ preparation }) => preparation);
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
 * The recorded requests of one kind that the settlement engine takes, per pool in arrival order across kinds. An open
 * attempt of either kind holds back every other request of its pool until its result is saved.
 */
export function createSettlementStore<K extends LiquidityRequestKind>(
  kind: K,
): SettlementStore<SettlementRequest<StoredRequestPreparations[K]['preparation']['quote']>, StoredSettlementResult> {
  const table: LiquidityRequestTable = requestTables[kind];
  const requests = sql<SettlementRow<StoredRequestPreparations[K]>>`${sql.table(table)}`.as('r');
  const otherTables = Object.values(requestTables).filter((other) => other !== table);

  function selectUnsettledRequests(db: Db) {
    return (
      db
        .selectFrom(requests)
        .leftJoin('settlements as s', (join) => join.onRef('s.pool_id', '=', 'r.pool_id').on('s.result', 'is', null))
        .where('r.confirmation', 'is not', null)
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
                      .where(sql<boolean>`(o.created_at, o.id) < (r.created_at, r.id)`),
                  ),
                ),
              ),
            ),
          ]),
        )
    );
  }

  async function findNextSettlement(db: Db, poolId: string) {
    const row = await selectUnsettledRequests(db)
      .select(['r.id', 'r.preparation', 'r.confirmation', 's.command_id', 's.operator_party', 's.begin_offset'])
      .where('r.pool_id', '=', poolId)
      .orderBy('r.created_at')
      .orderBy('r.id')
      .limit(1)
      .$narrowType<{ confirmation: NotNull }>()
      .executeTakeFirst();
    if (!row) return undefined;
    const { preparation, settlementId } = row.preparation;
    return {
      id: row.id,
      request: { preparation, settlementId, allocations: row.confirmation },
      commandId: row.command_id,
      operator: row.operator_party,
      beginOffset: row.begin_offset === null ? null : Number(row.begin_offset),
    };
  }

  async function insertRequestSettlement(db: Db, requestId: string, attempt: SettlementAttempt<unknown>) {
    await db.transaction().execute(async (trx) => {
      await insertSettlement(trx, kind, attempt);
      await trx
        .updateTable(table)
        .set({ settlement_id: attempt.commandId })
        .where('id', '=', requestId)
        .where('pool_id', '=', attempt.poolId)
        .where('confirmation', 'is not', null)
        .where('settlement_id', 'is', null)
        .returning('id')
        .executeTakeFirstOrThrow();
    });
  }

  return {
    listUnsettledPools: (db) => selectUnsettledRequests(db).select('r.pool_id as poolId').distinct().execute(),
    findNextSettlement,
    insertSettlement: insertRequestSettlement,
    saveSettlementOffset,
    saveSettlementResult,
  };
}
