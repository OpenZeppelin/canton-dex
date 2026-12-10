/** The reasons, as `SkipReason` in `app/contracts/daml/Lib/Tokens.daml`, for which the settlement dry run skips. */
export type PoolSkipReason =
  | 'Expired'
  | 'BelowMinLpOut'
  | 'RatioOutOfBand'
  | 'BelowMinPayout'
  | 'ExceedsSupply'
  | 'BelowMinOut'
  | 'OutputOffCurve'
  | 'OutputNotPositive';

/** What the pool would do with one request at a pool state: settle it and leave the next state, or skip it. */
export type DryRunOutcome<State> =
  | { outcome: 'settled'; state: State }
  | { outcome: 'skipped'; reason: PoolSkipReason };

/** A request that the settlement dry run expects the pool to skip, with the pool's skip reason. */
export interface DryRunSkip<Request> {
  request: Request;
  reason: PoolSkipReason;
}

/**
 * Runs the pool's checks off-ledger over the requests in arrival order. The pool skips a request past its deadline
 * before its other checks. Each settled request changes the state for the next one. A skipped request leaves the state
 * unchanged, as on ledger, so leaving it out of the attempt changes nothing for the others. Returns the requests the
 * pool would skip.
 */
export function dryRunRequests<State, Request>(
  state: State,
  requests: readonly Request[],
  getDeadline: (request: Request) => string,
  dryRunRequest: (state: State, request: Request) => DryRunOutcome<State>,
): DryRunSkip<Request>[] {
  const skipped: DryRunSkip<Request>[] = [];
  for (const request of requests) {
    const outcome: DryRunOutcome<State> =
      Date.parse(getDeadline(request)) <= Date.now()
        ? { outcome: 'skipped', reason: 'Expired' }
        : dryRunRequest(state, request);
    if (outcome.outcome === 'skipped') skipped.push({ request, reason: outcome.reason });
    else state = outcome.state;
  }
  return skipped;
}
