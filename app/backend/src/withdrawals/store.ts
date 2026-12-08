import {
  decimalToUnits,
  unitsToDecimal,
  type PoolSummary,
  type WithdrawalRequest,
  type WithdrawalRequestInput,
  type LiquidityRequestListQuery,
} from '@canton-dex/shared';
import type { Selectable } from 'kysely';
import type { Db, WithdrawalRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import { loadRequestPage } from '../liquidity-requests/store.js';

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

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadWithdrawalRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'withdrawal_requests', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('withdrawal_requests').selectAll().where('id', 'in', requestIds).execute();
    return rows.map(toWithdrawalRequest);
  });
}
