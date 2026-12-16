import type { SkipReason } from '../platform/database.js';

/** The pool's skip reasons that the settlement dry run checks. */
export type PoolSkipReason = Extract<
  SkipReason,
  | 'Expired'
  | 'BelowMinLpOut'
  | 'RatioOutOfBand'
  | 'BelowMinPayout'
  | 'ExceedsSupply'
  | 'BelowMinOut'
  | 'OutputOffCurve'
  | 'OutputNotPositive'
>;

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
 * Returns a dry run that runs the pool's checks off-ledger over requests in arrival order, from the state the requests
 * of earlier calls left, and returns those the pool would skip. The pool skips a request past its deadline before its
 * other checks. Each settled request changes the state for the next one. A skipped request leaves the state unchanged,
 * as on ledger, so leaving it out of the attempt changes nothing for the others.
 */
export function createSettlementDryRun<State, Request>(
  state: State,
  getDeadline: (request: Request) => string,
  dryRunRequest: (state: State, request: Request) => DryRunOutcome<State>,
) {
  return (requests: readonly Request[]) => {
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
  };
}
