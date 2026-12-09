import {
  decimalToUnits,
  unitsToDecimal,
  type DepositPreparation,
  type DepositRequest,
  type LiquidityRequestListQuery,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type { Db, DepositRequestsTable, StoredRequestPreparation } from '../platform/database.js';
import { createSettlementStore, loadRequestPage, requestPreparationColumns } from '../liquidity-requests/store.js';
import { toIsoInstant } from '../platform/helpers.js';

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

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadDepositRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'deposit', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('deposit_requests').select(summaryColumns).where('id', 'in', requestIds).execute();
    return rows.map(toDepositRequest);
  });
}

export const depositSettlementStore = createSettlementStore('deposit');
