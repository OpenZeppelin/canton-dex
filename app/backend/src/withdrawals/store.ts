import {
  decimalToUnits,
  unitsToDecimal,
  type LiquidityRequestListQuery,
  type PoolSummary,
  type WithdrawalPreparation,
  type WithdrawalRequest,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type { Db, StoredRequestPreparation, WithdrawalRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import {
  createSettlementStore,
  loadRequestPage,
  requestPreparationColumns,
  requestStateColumns,
  toRequestState,
  type RequestStateRow,
} from '../liquidity-requests/store.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'lp_amount', 'tolerance_bps', 'created_at'] as const;
const summaryColumns = [...requestColumns, ...requestStateColumns] as const;

type WithdrawalRow = Pick<Selectable<WithdrawalRequestsTable>, (typeof requestColumns)[number]>;
function toWithdrawalRequest(row: WithdrawalRow & RequestStateRow): WithdrawalRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    poolId: row.pool_id,
    lpAmount: unitsToDecimal(decimalToUnits(row.lp_amount)),
    toleranceBps: row.tolerance_bps,
    createdAt: toIsoInstant(row.created_at),
    ...toRequestState(row),
  };
}

export function findWithdrawalPreparation(db: Db, requestId: string) {
  return db
    .selectFrom('withdrawal_requests')
    .select(requestPreparationColumns)
    .where('id', '=', requestId)
    .executeTakeFirst();
}

export function saveWithdrawalPreparation(
  db: Db,
  traderAccountId: string,
  preparation: StoredRequestPreparation<WithdrawalPreparation, 'withdrawal'>,
) {
  const { requestId, quote } = preparation.preparation;
  return db
    .insertInto('withdrawal_requests')
    .values({
      id: requestId,
      trader_account_id: traderAccountId,
      pool_id: quote.input.poolId,
      lp_amount: quote.input.lpAmount,
      tolerance_bps: quote.input.toleranceBps,
      preparation: JSON.stringify(preparation),
    })
    .onConflict((conflict) =>
      conflict
        .column('id')
        // Concurrent retries of the same request must receive the first transaction. The update changes nothing,
        // so the row is returned only to the same trader; the workflow compares its quote with the reviewed one.
        .doUpdateSet({ preparation: sql`withdrawal_requests.preparation` })
        .where('withdrawal_requests.trader_account_id', '=', traderAccountId),
    )
    .returning(requestPreparationColumns)
    .executeTakeFirst();
}

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadWithdrawalRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'withdrawal', pools, query, async (requestIds) => {
    const rows = await db
      .selectFrom('withdrawal_requests')
      .select(summaryColumns)
      .where('id', 'in', requestIds)
      .execute();
    return rows.map(toWithdrawalRequest);
  });
}

export const withdrawalSettlementStore = createSettlementStore('withdrawal');
