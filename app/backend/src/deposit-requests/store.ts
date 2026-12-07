import {
  decimalToUnits,
  unitsToDecimal,
  type DepositRequest,
  type DepositRequestInput,
  type DepositRequestListQuery,
  type DepositRequestPage,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type { Db, DepositRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';

const PAGE_SIZE = 25;

function toDepositRequest(row: Selectable<DepositRequestsTable>): DepositRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    poolId: row.pool_id,
    baseAmount: unitsToDecimal(decimalToUnits(row.base_amount)),
    quoteAmount: unitsToDecimal(decimalToUnits(row.quote_amount)),
    createdAt: toIsoInstant(row.created_at),
  };
}

export async function findDepositRequest(db: Db, requestId: string): Promise<DepositRequest | undefined> {
  const row = await db.selectFrom('deposit_requests').selectAll().where('id', '=', requestId).executeTakeFirst();
  return row && toDepositRequest(row);
}

export async function insertOrFindDepositRequest(
  db: Db,
  requestId: string,
  traderAccountId: string,
  input: DepositRequestInput,
): Promise<DepositRequest> {
  const row = await db
    .insertInto('deposit_requests')
    .values({
      id: requestId,
      trader_account_id: traderAccountId,
      pool_id: input.poolId,
      base_amount: input.baseAmount,
      quote_amount: input.quoteAmount,
    })
    .onConflict((conflict) => conflict.column('id').doNothing())
    .returningAll()
    .executeTakeFirst();
  if (row) return toDepositRequest(row);
  // A concurrent insert can win. Read its row in a new statement after the conflict is resolved.
  const recorded = await findDepositRequest(db, requestId);
  if (!recorded) throw new Error('The deposit request disappeared after a concurrent insert');
  return recorded;
}

/** One page of requests, or `invalid-cursor` when the cursor names no request the search and pools show. */
export type DepositRequestPageResult =
  | ({ outcome: 'page' } & Pick<DepositRequestPage, 'items' | 'nextCursor'>)
  | { outcome: 'invalid-cursor' };

export async function loadDepositRequestPage(
  db: Db,
  pools: readonly PoolSummary[],
  { cursor, search }: DepositRequestListQuery,
): Promise<DepositRequestPageResult> {
  if (pools.length === 0)
    return cursor ? { outcome: 'invalid-cursor' } : { outcome: 'page', items: [], nextCursor: null };
  let requests = db.selectFrom('deposit_requests').where(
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
    items: page.map(toDepositRequest),
    nextCursor: rows.length > PAGE_SIZE ? (page.at(-1)?.id ?? null) : null,
  };
}
