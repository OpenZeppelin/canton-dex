import {
  decimalToUnits,
  unitsToDecimal,
  type DepositRequest,
  type LiquidityRequestListQuery,
  type PoolSummary,
} from '@canton-dex/shared';
import type { Selectable } from 'kysely';
import type { Db, DepositRequestsTable, StoredRequestPreparations } from '../platform/database.js';
import {
  createSettlementStore,
  loadRequestPage,
  requestPartyId,
  saveRequestPreparation,
  requestStateColumns,
  toRequestState,
  type RequestStateRow,
} from '../liquidity-requests/store.js';
import { toIsoInstant } from '../platform/helpers.js';

const requestColumns = ['id', 'trader_account_id', 'pool_id', 'base_amount', 'quote_amount', 'created_at'] as const;
const summaryColumns = [...requestColumns, requestPartyId.as('partyId'), ...requestStateColumns] as const;

type DepositRow = Pick<Selectable<DepositRequestsTable>, (typeof requestColumns)[number]> &
  Pick<DepositRequest, 'partyId'>;
function toDepositRequest(row: DepositRow & RequestStateRow): DepositRequest {
  return {
    requestId: row.id,
    traderAccountId: row.trader_account_id,
    partyId: row.partyId,
    poolId: row.pool_id,
    baseAmount: unitsToDecimal(decimalToUnits(row.base_amount)),
    quoteAmount: unitsToDecimal(decimalToUnits(row.quote_amount)),
    createdAt: toIsoInstant(row.created_at),
    ...toRequestState(row),
  };
}

export const saveDepositPreparation = (db: Db, traderAccountId: string, stored: StoredRequestPreparations['deposit']) =>
  saveRequestPreparation(db, 'deposit', traderAccountId, stored, {
    base_amount: stored.preparation.quote.baseAmount,
    quote_amount: stored.preparation.quote.quoteAmount,
  });

/** Reads the requests of the operator's pools a page at a time, newest first. */
export function loadDepositRequestPage(db: Db, pools: readonly PoolSummary[], query: LiquidityRequestListQuery) {
  return loadRequestPage(db, 'deposit', pools, query, async (requestIds) => {
    const rows = await db.selectFrom('deposit_requests').select(summaryColumns).where('id', 'in', requestIds).execute();
    return rows.map(toDepositRequest);
  });
}

export const depositSettlementStore = createSettlementStore('deposit');
