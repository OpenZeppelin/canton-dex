import type { ClosedSettlementAttempt, PoolRequestResult } from '../src/platform/database.js';

export const committedAttempt = { outcome: 'committed', updateId: 'settlement', stateCid: 'successor' } as const;
export const settledRequest = { outcome: 'settled', receiptCid: 'receipt' } as const;
export const skippedRequest = { outcome: 'skipped', reason: 'BelowMinLpOut' } as const;

interface AttemptRequests {
  requests: readonly { preparation: { requestId: string } }[];
}

export const getRequestIds = ({ requests }: AttemptRequests) =>
  requests.map(({ preparation }) => preparation.requestId);

/** The committed result of an attempt whose requests the pool settles, or as `results` gives by request ID. */
export function createCommittedSettlement(
  attempt: AttemptRequests,
  results: Record<string, PoolRequestResult> = {},
): ClosedSettlementAttempt {
  const requestResults = Object.fromEntries(getRequestIds(attempt).map((id) => [id, results[id] ?? settledRequest]));
  return { ...committedAttempt, requestResults };
}
