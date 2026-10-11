import type { Settlement, SettlementStatus } from '../../lib/api/types';
import { compareInstants } from '../../lib/instant';

const phase: Record<SettlementStatus, number> = {
  PREPARING: 0,
  SUBMITTING: 1,
  UNRESOLVED: 2,
  CONFIRMED: 3,
  REJECTED: 3,
  CANCELLED: 3,
};

/** A ledger confirmation can carry an effective time earlier than the unresolved observation. */
export function newestBatch(current: Settlement, candidate: Settlement | undefined): Settlement {
  if (!candidate || candidate.settlementId !== current.settlementId || candidate.poolId !== current.poolId)
    return current;
  const advance = phase[candidate.status] - phase[current.status];
  return advance > 0 || (advance === 0 && compareInstants(candidate.updatedAt, current.updatedAt) > 0)
    ? candidate
    : current;
}
