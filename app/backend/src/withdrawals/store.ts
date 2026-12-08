import {
  decimalToUnits,
  unitsToDecimal,
  type PoolSummary,
  type WithdrawalRequest,
  type WithdrawalRequestInput,
  type WithdrawalRequestListQuery,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type { Db, WithdrawalRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';

const PAGE_SIZE = 25;

function toWithdrawalRequest(row: Selectable<WithdrawalRequestsTable>): WithdrawalRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    poolId: row.pool_id,
    lpAmount: unitsToDecimal(decimalToUnits(row.lp_amount)),
    toleranceBps: row.tolerance_bps,
    status: row.status,
    createdAt: toIsoInstant(row.created_at),
  };
}

export async function findWithdrawalRequest(db: Db, requestId: string): Promise<WithdrawalRequest | undefined> {
  const row = await db.selectFrom('withdrawal_requests').selectAll().where('id', '=', requestId).executeTakeFirst();
  return row && toWithdrawalRequest(row);
}

/** Inserts the request, or returns the one a concurrent insert under the same ID recorded first. */
export async function insertOrFindWithdrawalRequest(
  db: Db,
  requestId: string,
  traderAccountId: string,
  input: WithdrawalRequestInput,
): Promise<WithdrawalRequest> {
  const row = await db
    .insertInto('withdrawal_requests')
    .values({
      id: requestId,
      trader_account_id: traderAccountId,
      pool_id: input.poolId,
      lp_amount: input.lpAmount,
      tolerance_bps: input.toleranceBps,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .returningAll()
    .executeTakeFirst();
  if (row) return toWithdrawalRequest(row);
  // A concurrent insert can win. Read its row in a new statement after the conflict is resolved.
  const recorded = await findWithdrawalRequest(db, requestId);
  if (!recorded) throw new Error('The withdrawal request disappeared after a concurrent insert');
  return recorded;
}

/** One page of requests, or `invalid-cursor` when the cursor names no request the search and pools show. */
export type WithdrawalRequestPageResult =
  | ({ outcome: 'page' } & Pick<WithdrawalRequestPage, 'items' | 'nextCursor'>)
  | { outcome: 'invalid-cursor' };

/** Reads the requests of the pools, newest first, filtered by a case-insensitive literal search. */
export async function loadWithdrawalRequestPage(
  db: Db,
  pools: readonly PoolSummary[],
  { cursor, search }: WithdrawalRequestListQuery,
): Promise<WithdrawalRequestPageResult> {
  if (pools.length === 0)
    return cursor ? { outcome: 'invalid-cursor' } : { outcome: 'page', items: [], nextCursor: null };
  let requests = db.selectFrom('withdrawal_requests').where(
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
    .selectAll()
    .orderBy('created_at', 'desc')
    .orderBy('id', 'asc')
    .limit(PAGE_SIZE + 1)
    .execute();
  const page = rows.slice(0, PAGE_SIZE);
  return {
    outcome: 'page',
    items: page.map(toWithdrawalRequest),
    nextCursor: rows.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
  };
}
