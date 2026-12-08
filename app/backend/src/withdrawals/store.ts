import {
  decimalToUnits,
  unitsToDecimal,
  type PoolSummary,
  type WithdrawalRequest,
  type WithdrawalPreparation,
  type WithdrawalRequestInput,
  type LiquidityRequestListQuery,
} from '@canton-dex/shared';
import { sql, type Selectable } from 'kysely';
import type { Db, StoredRequestPreparation, WithdrawalRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import { loadRequestPage, requestPreparationColumns } from '../liquidity-requests/store.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'lp_amount', 'tolerance_bps', 'created_at'] as const;
// TEMPORARY(withdrawal ticket signing): a row without a preparation is unsigned.
const requestStatus = sql<WithdrawalRequest['status']>`case
  when confirmation is not null then 'confirmed'
  when preparation is not null then 'pending' else 'unsigned'
end`.as('status');
const summaryColumns = [...requestColumns, requestStatus] as const;

type WithdrawalRow = Pick<Selectable<WithdrawalRequestsTable>, (typeof requestColumns)[number]>;
function toWithdrawalRequest(row: WithdrawalRow & { status: WithdrawalRequest['status'] }): WithdrawalRequest {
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

/** TEMPORARY(withdrawal ticket signing): reads an unsigned request. */
export async function findWithdrawalRequest(db: Db, requestId: string): Promise<WithdrawalRequest | undefined> {
  const row = await db
    .selectFrom('withdrawal_requests')
    .select(summaryColumns)
    .where('id', '=', requestId)
    .executeTakeFirst();
  return row && toWithdrawalRequest(row);
}

/**
 * The prepared withdrawal under this ID. TEMPORARY(withdrawal ticket signing): an unsigned row has no preparation.
 */
export async function findWithdrawalPreparation(db: Db, requestId: string) {
  const row = await db
    .selectFrom('withdrawal_requests')
    .select(requestPreparationColumns)
    .where('id', '=', requestId)
    .executeTakeFirst();
  return row?.stored ? { ...row, stored: row.stored } : undefined;
}

/**
 * Inserts the prepared withdrawal, or returns the one a concurrent retry of the same trader stored first. A row under
 * the same ID that another trader wrote is not returned. TEMPORARY(withdrawal ticket signing): neither is an unsigned row.
 */
export async function saveWithdrawalPreparation(
  db: Db,
  traderAccountId: string,
  preparation: StoredRequestPreparation<WithdrawalPreparation, 'withdrawal'>,
) {
  const { requestId, quote } = preparation.preparation;
  const row = await db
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
        // The update changes nothing, so the first transaction is returned only to the same trader.
        .doUpdateSet({ preparation: sql`withdrawal_requests.preparation` })
        .where('withdrawal_requests.trader_account_id', '=', traderAccountId),
    )
    .returning(requestPreparationColumns)
    .executeTakeFirst();
  return row?.stored ? { ...row, stored: row.stored } : undefined;
}

/** TEMPORARY(withdrawal ticket signing): inserts the unsigned request, or returns the one a concurrent insert recorded first. */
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
    .returning(summaryColumns)
    .executeTakeFirst();
  if (row) return toWithdrawalRequest(row);
  // A concurrent insert can win. Read its row in a new statement after the conflict is resolved.
  const recorded = await findWithdrawalRequest(db, requestId);
  if (!recorded) throw new Error('The withdrawal request disappeared after a concurrent insert');
  return recorded;
}

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadWithdrawalRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'withdrawal_requests', pools, query, async (requestIds) => {
    const rows = await db
      .selectFrom('withdrawal_requests')
      .select(summaryColumns)
      .where('id', 'in', requestIds)
      .execute();
    return rows.map(toWithdrawalRequest);
  });
}
