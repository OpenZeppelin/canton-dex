import {
  depositTermsKey,
  type DepositRequest,
  type DepositRequestInput,
  type DepositRequestListQuery,
  type DepositRequestPage,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { depositRequestsForPools, findDepositRequest, insertOrFindDepositRequest } from './store.js';

export type DepositRequestServices = PoolQueries & { readonly db: Db };

export async function recordDepositRequest(
  { db, traderPools }: DepositRequestServices,
  trader: Caller,
  requestId: string,
  input: DepositRequestInput,
): Promise<DepositRequest> {
  const traderAccountId = trader.account.id;
  const existing = await findDepositRequest(db, requestId);
  if (existing?.traderAccountId !== traderAccountId) {
    const pools = await traderPools(trader);
    if (!pools.some(({ poolId, hasPoolAccess }) => poolId === input.poolId && hasPoolAccess)) throw new AccessDenied();
  }
  const recorded = existing ?? (await insertOrFindDepositRequest(db, requestId, traderAccountId, input));
  if (recorded.traderAccountId !== traderAccountId || depositTermsKey(recorded) !== depositTermsKey(input))
    throw new HttpError(409, 'This deposit request ID is already in use');
  return recorded;
}

export async function listDepositRequests(
  { db, operatorPools }: DepositRequestServices,
  operator: Caller,
  query: DepositRequestListQuery,
): Promise<DepositRequestPage> {
  const pools = (await operatorPools(operator)) ?? [];
  const page = await depositRequestsForPools(db, pools, query);
  if (!page) throw new HttpError(400, 'Invalid deposit request cursor', 'INVALID_REQUEST');
  return { ...page, pools };
}
