import {
  decimalToUnits,
  unitsToDecimal,
  type DepositRequest,
  type LiquidityRequestListQuery,
  type PoolSummary,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type {
  Db,
  DepositRequestsTable,
  StoredDepositConfirmation,
  StoredDepositPreparation,
} from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import { loadRequestPage } from '../liquidity-requests/store.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'base_amount', 'quote_amount', 'created_at'] as const;
const requestStatus = sql<DepositRequest['status']>`case
  when confirmation is not null then 'confirmed' else 'pending'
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
        // Concurrent retries of the same request must receive the first transaction. The update changes nothing,
        // so the row is returned only to the same trader; the workflow compares its quote with the reviewed one.
        .doUpdateSet({ preparation: sql`deposit_requests.preparation` })
        .where('deposit_requests.trader_account_id', '=', traderAccountId),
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

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadDepositRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'deposit_requests', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('deposit_requests').select(summaryColumns).where('id', 'in', requestIds).execute();
    return rows.map(toDepositRequest);
  });
}
