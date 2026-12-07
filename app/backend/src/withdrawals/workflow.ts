import {
  getWithdrawalTermsKey,
  type WithdrawalRequest,
  type WithdrawalRequestInput,
  type WithdrawalRequestListQuery,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { findWithdrawalRequest, insertOrFindWithdrawalRequest, loadWithdrawalRequestPage } from './store.js';

export type WithdrawalRequestServices = PoolQueries & { readonly db: Db };

/**
 * Records an unsigned withdrawal request under the client's ID, for a pool the trader can access. A retry with
 * the same ID and equivalent terms returns the recorded request; other terms or another trader get HTTP 409.
 */
export async function recordWithdrawalRequest(
  { db, listTraderPools }: WithdrawalRequestServices,
  trader: Caller,
  requestId: string,
  input: WithdrawalRequestInput,
): Promise<WithdrawalRequest> {
  const traderAccountId = trader.account.id;
  const existing = await findWithdrawalRequest(db, requestId);
  if (existing?.traderAccountId !== traderAccountId) {
    const pool = (await listTraderPools(trader)).find(({ poolId }) => poolId === input.poolId);
    if (!pool?.hasPoolAccess) throw new AccessDenied();
  }
  const recorded = existing ?? (await insertOrFindWithdrawalRequest(db, requestId, traderAccountId, input));
  if (recorded.traderAccountId !== traderAccountId || getWithdrawalTermsKey(recorded) !== getWithdrawalTermsKey(input))
    throw new HttpError(409, 'This withdrawal request ID is already in use');
  return recorded;
}

/** One page of withdrawal requests in the operator's delegated pools, newest first, with those pools. */
export async function listWithdrawalRequests(
  { db, loadOperatorPools }: WithdrawalRequestServices,
  operator: Caller,
  query: WithdrawalRequestListQuery,
): Promise<WithdrawalRequestPage> {
  const result = await loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  const page = await loadWithdrawalRequestPage(db, pools, query);
  if (page.outcome === 'invalid-cursor')
    throw new HttpError(400, 'Invalid withdrawal request cursor', 'INVALID_REQUEST');
  return { items: page.items, nextCursor: page.nextCursor, pools };
}
