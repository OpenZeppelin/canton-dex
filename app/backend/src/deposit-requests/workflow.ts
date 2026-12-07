import {
  getDepositTermsKey,
  isQuantized,
  type DepositRequest,
  type DepositRequestInput,
  type DepositRequestListQuery,
  type DepositRequestPage,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { findDepositRequest, insertOrFindDepositRequest, loadDepositRequestPage } from './store.js';

export type DepositRequestServices = PoolQueries & { readonly db: Db };

export async function recordDepositRequest(
  { db, listTraderPools }: DepositRequestServices,
  trader: Caller,
  requestId: string,
  input: DepositRequestInput,
): Promise<DepositRequest> {
  const traderAccountId = trader.account.id;
  const existing = await findDepositRequest(db, requestId);
  if (existing?.traderAccountId !== traderAccountId) {
    const pool = (await listTraderPools(trader)).find(({ poolId }) => poolId === input.poolId);
    if (!pool?.hasPoolAccess) throw new AccessDenied();
    // The ledger refuses a deposit whose amounts are finer than the tokens, so such a request could never settle.
    if (!isQuantized(input.baseAmount, pool.baseDecimals) || !isQuantized(input.quoteAmount, pool.quoteDecimals))
      throw new HttpError(400, 'A deposit amount has more decimal places than its token', 'INVALID_REQUEST');
  }
  const recorded = existing ?? (await insertOrFindDepositRequest(db, requestId, traderAccountId, input));
  if (recorded.traderAccountId !== traderAccountId || getDepositTermsKey(recorded) !== getDepositTermsKey(input))
    throw new HttpError(409, 'This deposit request ID is already in use');
  return recorded;
}

export async function listDepositRequests(
  { db, loadOperatorPools }: DepositRequestServices,
  operator: Caller,
  query: DepositRequestListQuery,
): Promise<DepositRequestPage> {
  const result = await loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  const page = await loadDepositRequestPage(db, pools, query);
  if (page.outcome === 'invalid-cursor') throw new HttpError(400, 'Invalid deposit request cursor', 'INVALID_REQUEST');
  return { items: page.items, nextCursor: page.nextCursor, pools };
}
