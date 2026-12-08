import type { LiquidityRequestPage, LiquidityRequestRecord, PoolSummary, SnapPreparation } from '@canton-dex/shared';
import { ledgerTimeToleranceMs } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { getPartyPath, getVerifiedPartyId, selectOwnOnboarding } from '../onboarding/store.js';
import { requireApproval } from '../onboarding/workflow.js';
import type { Db } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import type { SigningParty } from './request-ledger.js';
import type { RequestPageResult } from './store.js';

/** The trader's verified party and how it signs: with the registered Snap key, or through its CIP-0103 wallet. */
export async function requireSigningParty(db: Db, trader: Caller): Promise<SigningParty> {
  const row = await selectOwnOnboarding(db, trader.account.id).executeTakeFirst();
  if (row) requireApproval(row);
  const partyId = row && getVerifiedPartyId(row);
  if (row && partyId) {
    const path = getPartyPath(row);
    if (path === 'registered' && row.topology) return { wallet: 'snap', ...row.topology };
    if (path === 'linked' && row.party_challenge)
      return { wallet: 'cip103', partyId, synchronizerId: row.party_challenge.synchronizerId };
  }
  throw new HttpError(409, 'Verify your party before you sign a liquidity request', 'PARTY_REQUIRED');
}

/**
 * The last record time at which the request can still commit. A signed Snap transaction expires at its maximum record
 * time. A CIP-0103 wallet submits its own transaction, which the choice accepts only before the settlement deadline in
 * ledger time, and Canton records it within the tolerance of that ledger time.
 */
export function getSubmissionDeadline(
  preparation: { quote: { settlementDeadline: string } } & (
    | { wallet: 'snap'; snap: SnapPreparation }
    | { wallet: 'cip103' }
  ),
): string {
  if (preparation.wallet === 'snap') return preparation.snap.expiresAt;
  return new Date(Date.parse(preparation.quote.settlementDeadline) + ledgerTimeToleranceMs).toISOString();
}

/** One page of requests in the operator's delegated pools, newest first, with those pools. */
export async function listOperatorRequests<T extends LiquidityRequestRecord>(
  { loadOperatorPools }: Pick<PoolQueries, 'loadOperatorPools'>,
  operator: Caller,
  loadPage: (pools: readonly PoolSummary[]) => Promise<RequestPageResult<T>>,
): Promise<LiquidityRequestPage<T>> {
  const result = await loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  const page = await loadPage(pools);
  if (page.outcome === 'invalid-cursor') throw new HttpError(400, 'Invalid request cursor', 'INVALID_REQUEST');
  return { items: page.items, nextCursor: page.nextCursor, pools };
}
