import type { GovernancePool, GovernanceStatus } from '../../lib/api/types';

/** Retain the invited party's proposal and outcome without exposing other invitations. */
export function successorPools(
  venue: GovernanceStatus,
  partyId: string | undefined,
): GovernancePool[] {
  if (!partyId) return [];
  return venue.pools.flatMap((pool) => {
    const proposal = pool.proposal?.successor === partyId ? pool.proposal : null;
    const lastDecision = pool.lastDecision?.successor === partyId ? pool.lastDecision : null;
    return proposal || lastDecision ? [{ ...pool, proposal, lastDecision }] : [];
  });
}

export function hasSuccessionInvitation(
  venue: GovernanceStatus | undefined,
  partyId: string | undefined,
): boolean {
  return venue !== undefined && successorPools(venue, partyId).length > 0;
}
