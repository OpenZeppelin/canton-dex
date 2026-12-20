import {
  decimalToUnits,
  unitsToDecimal,
  type LiquidityRequestListQuery,
  type PoolSummary,
  type WithdrawalRequest,
} from '@canton-dex/shared';
import type { Selectable } from 'kysely';
import type { Db, StoredRequestPreparations, WithdrawalRequestsTable } from '../platform/database.js';
import { toIsoInstant } from '../platform/helpers.js';
import {
  createSettlementStore,
  loadRequestPage,
  requestPartyId,
  saveRequestPreparation,
  requestStateColumns,
  toRequestState,
  type RequestStateRow,
} from '../liquidity-requests/store.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'lp_amount', 'tolerance_bps', 'created_at'] as const;
const summaryColumns = [...requestColumns, requestPartyId.as('partyId'), ...requestStateColumns] as const;

type WithdrawalRow = Pick<Selectable<WithdrawalRequestsTable>, (typeof requestColumns)[number]> &
  Pick<WithdrawalRequest, 'partyId'>;
function toWithdrawalRequest(row: WithdrawalRow & RequestStateRow): WithdrawalRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    partyId: row.partyId,
    poolId: row.pool_id,
    lpAmount: unitsToDecimal(decimalToUnits(row.lp_amount)),
    toleranceBps: row.tolerance_bps,
    createdAt: toIsoInstant(row.created_at),
    ...toRequestState(row),
  };
}

export const saveWithdrawalPreparation = (
  db: Db,
  traderAccountId: string,
  stored: StoredRequestPreparations['withdrawal'],
) =>
  saveRequestPreparation(db, 'withdrawal', traderAccountId, stored, {
    lp_amount: stored.preparation.quote.input.lpAmount,
    tolerance_bps: stored.preparation.quote.input.toleranceBps,
  });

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
