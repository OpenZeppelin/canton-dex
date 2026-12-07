import {
  decimalToUnits,
  unitsToDecimal,
  type DepositRequest,
  type DepositRequestInput,
  type DepositRequestListQuery,
  type DepositRequestPage,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type NotNull, type Selectable } from 'kysely';
import type {
  Db,
  DepositRequestsTable,
  StoredDepositConfirmation,
  StoredDepositPreparation,
  StoredSettlementResult,
} from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import type { SettlementAttempt } from './settlement-ledger.js';

const PAGE_SIZE = 25;
const requestColumns = ['id', 'trader_account_id', 'pool_id', 'base_amount', 'quote_amount', 'created_at'] as const;
const requestStatus = sql<DepositRequest['status']>`case
  when confirmation is not null then 'confirmed'
  when preparation is not null then 'pending' else 'unsigned'
end`.as('status');
const summaryColumns = [...requestColumns, requestStatus] as const;
const preparationColumns = [
  'trader_account_id as traderAccountId',
  'preparation as stored',
  sql<boolean>`confirmation is not null`.as('confirmed'),
] as const;

type DepositRow = Pick<Selectable<DepositRequestsTable>, (typeof requestColumns)[number]>;
function toDepositRequest(row: DepositRow & { status: DepositRequest['status'] }): DepositRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    poolId: row.pool_id,
    baseAmount: unitsToDecimal(decimalToUnits(row.base_amount)),
    quoteAmount: unitsToDecimal(decimalToUnits(row.quote_amount)),
    createdAt: toIsoInstant(row.created_at),
    status: row.status,
  };
}

export async function findDepositRequest(db: Db, requestId: string): Promise<DepositRequest | undefined> {
  const row = await db
    .selectFrom('deposit_requests')
    .select(summaryColumns)
    .where('id', '=', requestId)
    .executeTakeFirst();
  return row && toDepositRequest(row);
}

export function findDepositPreparation(db: Db, requestId: string) {
  return db.selectFrom('deposit_requests').select(preparationColumns).where('id', '=', requestId).executeTakeFirst();
}

export function saveDepositPreparation(db: Db, traderAccountId: string, preparation: StoredDepositPreparation) {
  const { requestId, quote } = preparation.preparation;
  return db
    .insertInto('deposit_requests')
    .values({
      id: requestId,
      trader_account_id: traderAccountId,
      pool_id: quote.input.poolId,
      base_amount: quote.baseAmount,
      quote_amount: quote.quoteAmount,
      preparation: JSON.stringify(preparation),
    })
    .onConflict((conflict) =>
      conflict
        .column('id')
        // Concurrent retries of the same request must receive the first transaction.
        .doUpdateSet({ preparation: sql`coalesce(deposit_requests.preparation, excluded.preparation)` })
        .where('deposit_requests.trader_account_id', '=', traderAccountId)
        .where('deposit_requests.pool_id', '=', quote.input.poolId)
        .where('deposit_requests.base_amount', '=', quote.baseAmount)
        .where('deposit_requests.quote_amount', '=', quote.quoteAmount),
    )
    .returning(preparationColumns)
    .executeTakeFirst();
}

export async function saveDepositConfirmation(db: Db, requestId: string, confirmation: StoredDepositConfirmation) {
  await db
    .updateTable('deposit_requests')
    .set({ confirmation: JSON.stringify(confirmation) })
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .execute();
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
    .returning(summaryColumns)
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
    .select(summaryColumns)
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

function selectUnsettledDeposits(db: Db) {
  return db
    .selectFrom('deposit_requests as r')
    .leftJoin('deposit_settlements as s', 's.request_id', 'r.id')
    .where('r.confirmation', 'is not', null)
    .where('s.result', 'is', null);
}

export function listUnsettledPools(db: Db) {
  return selectUnsettledDeposits(db).select('r.pool_id as poolId').distinct().execute();
}

/** A session lock serializes the pool while each checkpoint commits before the next ledger call. */
export function runWithSettlementPoolLock(db: Db, poolId: string, settle: (connection: Db) => Promise<void>) {
  return db.connection().execute(async (connection) => {
    const key = sql`hashtextextended(current_schema() || '.' || ${poolId}::text, 0)`;
    const { rows } = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(${key}) as acquired`.execute(
      connection,
    );
    if (!rows[0]?.acquired) return;
    try {
      await settle(connection);
    } finally {
      await sql`select pg_advisory_unlock(${key})`.execute(connection);
    }
  });
}

export function findNextSettlement(db: Db, poolId: string) {
  return (
    selectUnsettledDeposits(db)
      .select(['r.id', 'r.preparation', 'r.confirmation', 's.command_id', 's.operator_party', 's.begin_offset'])
      .where('r.pool_id', '=', poolId)
      // An existing attempt comes first. PostgreSQL sorts the new requests' NULL command IDs last.
      .orderBy('s.command_id')
      .orderBy('r.created_at')
      .orderBy('r.id')
      .limit(1)
      .$narrowType<{ preparation: NotNull; confirmation: NotNull }>()
      .executeTakeFirst()
  );
}

export function insertSettlement(db: Db, requestId: string, attempt: SettlementAttempt) {
  return db
    .insertInto('deposit_settlements')
    .values({
      request_id: requestId,
      pool_id: attempt.poolId,
      command_id: attempt.commandId,
      operator_party: attempt.operator,
      begin_offset: String(attempt.beginOffset),
    })
    .execute();
}

export function saveSettlementOffset(db: Db, requestId: string, offset: number) {
  return db
    .updateTable('deposit_settlements')
    .set({ begin_offset: String(offset) })
    .where('request_id', '=', requestId)
    .execute();
}

export function saveSettlementResult(db: Db, requestId: string, result: StoredSettlementResult) {
  return db
    .updateTable('deposit_settlements')
    .set({ result: JSON.stringify(result) })
    .where('request_id', '=', requestId)
    .execute();
}
