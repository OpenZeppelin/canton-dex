import {
  decimalToUnits,
  unitsToDecimal,
  type DepositPreparation,
  type DepositRequest,
  type LiquidityRequestListQuery,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type NotNull, type Selectable } from 'kysely';
import type { Db, DepositRequestsTable, StoredRequestPreparation } from '../platform/database.js';
import { loadRequestPage, requestPreparationColumns } from '../liquidity-requests/store.js';
import { toIsoInstant } from '../platform/helpers.js';
import type { SettlementAttempt } from '../settlements/settlement-engine.js';
import { insertSettlement, saveSettlementOffset, saveSettlementResult } from '../settlements/store.js';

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
  preparation: StoredRequestPreparation<DepositPreparation, 'deposit'>,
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

/** Reserves due unconfirmed deposits until the next retry, so ledger reads can run outside the database lock. */
export async function claimDepositsToConfirm(db: Db, limit: number, retryDelayMs: number) {
  const rows = await db
    .with('due', (db) =>
      db
        .selectFrom('deposit_requests')
        .select('id')
        .where('confirmation', 'is', null)
        .where('confirm_after', '<=', sql<string>`now()`)
        .orderBy('confirm_after')
        .orderBy('id')
        .limit(limit)
        .forUpdate()
        .skipLocked(),
    )
    .updateTable('deposit_requests')
    .from('due')
    .whereRef('deposit_requests.id', '=', 'due.id')
    .set({ confirm_after: sql<string>`now() + ${retryDelayMs} * interval '1 millisecond'` })
    .returning('preparation')
    .execute();
  return rows.map(({ preparation }) => preparation);
}

/** Stops polling an unconfirmed preparation after the ledger proves it expired. */
export async function markDepositConfirmationExpired(db: Db, requestId: string) {
  await db
    .updateTable('deposit_requests')
    .set({ confirm_after: null })
    .where('id', '=', requestId)
    .where('confirmation', 'is', null)
    .execute();
}

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadDepositRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'deposit_requests', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('deposit_requests').select(summaryColumns).where('id', 'in', requestIds).execute();
    return rows.map(toDepositRequest);
  });
}

function selectUnsettledDeposits(db: Db) {
  return (
    db
      .selectFrom('deposit_requests as r')
      .leftJoin('settlements as s', (join) => join.onRef('s.pool_id', '=', 'r.pool_id').on('s.result', 'is', null))
      .where('r.confirmation', 'is not', null)
      // With an open attempt, resume its request. With none, both IDs must be null.
      .whereRef('r.settlement_id', 'is not distinct from', 's.command_id')
  );
}

function listUnsettledPools(db: Db) {
  return selectUnsettledDeposits(db).select('r.pool_id as poolId').distinct().execute();
}

async function findNextSettlement(db: Db, poolId: string) {
  const row = await selectUnsettledDeposits(db)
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

async function insertDepositSettlement(db: Db, requestId: string, attempt: SettlementAttempt<unknown>) {
  await db.transaction().execute(async (trx) => {
    await insertSettlement(trx, 'deposit', attempt);
    await trx
      .updateTable('deposit_requests')
      .set({ settlement_id: attempt.commandId })
      .where('id', '=', requestId)
      .where('pool_id', '=', attempt.poolId)
      .where('confirmation', 'is not', null)
      .where('settlement_id', 'is', null)
      .returning('id')
      .executeTakeFirstOrThrow();
  });
}

export const depositSettlementStore = {
  listUnsettledPools,
  findNextSettlement,
  insertSettlement: insertDepositSettlement,
  saveSettlementOffset,
  saveSettlementResult,
};
