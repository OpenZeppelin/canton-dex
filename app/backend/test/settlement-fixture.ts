import type { ClosedSettlementAttempt, PoolRequestResult } from '../src/platform/database.js';

/** A settlement deadline an hour away, far enough for the settlement dry run to defer a request. */
export const createLaterDeadline = () => new Date(Date.now() + 3_600_000).toISOString();

/** A settlement deadline that has just passed. */
export const createPastDeadline = () => new Date(Date.now() - 1).toISOString();

/** A request, stored or as the settlement ledger takes it, with its quote changed and, if given, its request ID. */
export function toRequestWithQuote<S extends { preparation: { requestId: string; quote: object } }>(
  request: S,
  quote: Partial<S['preparation']['quote']>,
  requestId = request.preparation.requestId,
): S {
  const { preparation } = request;
  return { ...request, preparation: { ...preparation, requestId, quote: { ...preparation.quote, ...quote } } };
}

/** The result of a recorded request whose settlement attempt has not closed. */
export const queued = { outcome: 'queued' } as const;
export const committedAttempt = { outcome: 'committed', updateId: 'settlement', stateCid: 'successor' } as const;
/** What a settled request moved, as its trader and the operator see it. */
export const settledResult = {
  outcome: 'settled',
  baseAmount: '2',
  quoteAmount: '6',
  lpAmount: '3',
  settledAt: '2026-12-10T12:00:00.123456Z',
} as const;
export const settledRequest = { ...settledResult, receiptCid: 'receipt' } as const;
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
