import type {
  LiquidityRequestListQuery,
  LiquidityRequestPage,
  LiquidityRequestRecord,
  PoolSummary,
} from '@canton-dex/shared';
import { sql } from 'kysely';
import type { Db, StoredRequestConfirmation } from '../platform/database.js';

export const PAGE_SIZE = 25;

export function getRequestSearchMatches(term: string, pools: readonly PoolSummary[], columns: readonly string[]) {
  const matches = columns.map((column) => sql<boolean>`strpos(lower(${sql.ref(column)}::text), ${term}) > 0`);
  const poolIds = pools.filter(({ name }) => name.toLowerCase().includes(term)).map(({ poolId }) => poolId);
  if (poolIds.length) matches.push(sql<boolean>`${sql.ref('pool_id')} in (${sql.join(poolIds)})`);
  return matches;
}

/** The tables of liquidity requests. Both have the columns a page orders and searches by. */
export type LiquidityRequestTable = 'deposit_requests' | 'withdrawal_requests';

/** Whose request a row is, what was prepared for it and whether Canton confirmed it. */
export const requestPreparationColumns = [
  'trader_account_id as traderAccountId',
  'preparation as stored',
  sql<boolean>`confirmation is not null`.as('confirmed'),
] as const;

/** Records where Canton confirmed the request, once. */
export async function saveRequestConfirmation(
  db: Db,
  table: LiquidityRequestTable,
  requestId: string,
  confirmation: StoredRequestConfirmation,
) {
  await db
    .updateTable(table)
    .set({ confirmation: JSON.stringify(confirmation) })
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .execute();
}

/** One page of requests, or `invalid-cursor` when the cursor names no request the search and pools show. */
export type RequestPageResult<T extends LiquidityRequestRecord> =
  | ({ outcome: 'page' } & Pick<LiquidityRequestPage<T>, 'items' | 'nextCursor'>)
  | { outcome: 'invalid-cursor' };

/**
 * Reads the requests of the pools, newest first, filtered by a case-insensitive literal search. The table's own
 * columns come from `listItems`, called with the IDs of the page, so each feature reads only what it shows. The two
 * reads share no snapshot; a request is never deleted, so every ID of the page still has its row.
 */
export async function loadRequestPage<T extends LiquidityRequestRecord>(
  db: Db,
  table: LiquidityRequestTable,
  pools: readonly PoolSummary[],
  { cursor, search }: LiquidityRequestListQuery,
  listItems: (requestIds: readonly string[]) => Promise<T[]>,
): Promise<RequestPageResult<T>> {
  if (pools.length === 0)
    return cursor ? { outcome: 'invalid-cursor' } : { outcome: 'page', items: [], nextCursor: null };
  let requests = db.selectFrom(table).where(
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
