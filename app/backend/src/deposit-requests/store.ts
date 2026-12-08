import {
  decimalToUnits,
  unitsToDecimal,
  type DepositPreparation,
  type DepositRequest,
  type LiquidityRequestListQuery,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type NotNull, type Selectable } from 'kysely';
import type {
  Db,
  DepositRequestsTable,
  StoredRequestPreparation,
  StoredSettlementResult,
} from '../platform/database.js';
import { loadRequestPage, requestPreparationColumns } from '../liquidity-requests/store.js';
import { toIsoInstant } from '../platform/helpers.js';
import type { SettlementAttempt } from './settlement-ledger.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'base_amount', 'quote_amount', 'created_at'] as const;
const requestStatus = sql<DepositRequest['status']>`case
  when confirmation is not null then 'confirmed' else 'pending'
end`.as('status');
const summaryColumns = [...requestColumns, requestStatus] as const;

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

export function findDepositPreparation(db: Db, requestId: string) {
  return db
    .selectFrom('deposit_requests')
    .select(requestPreparationColumns)
    .where('id', '=', requestId)
    .executeTakeFirst();
}

export function saveDepositPreparation(
  db: Db,
  traderAccountId: string,
  preparation: StoredRequestPreparation<DepositPreparation>,
) {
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
        // Concurrent retries of the same request must receive the first transaction. The update changes nothing,
        // so the row is returned only to the same trader; the workflow compares its quote with the reviewed one.
        .doUpdateSet({ preparation: sql`deposit_requests.preparation` })
        .where('deposit_requests.trader_account_id', '=', traderAccountId),
    )
    .returning(requestPreparationColumns)
    .executeTakeFirst();
}

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadDepositRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'deposit_requests', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('deposit_requests').select(summaryColumns).where('id', 'in', requestIds).execute();
    return rows.map(toDepositRequest);
  });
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
      .$narrowType<{ confirmation: NotNull }>()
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
