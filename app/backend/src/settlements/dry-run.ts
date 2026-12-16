import { DecimalRangeError } from '@canton-dex/shared';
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

/**
 * A request that the settlement dry run leaves out of an attempt: the pool would skip it for the reason, or, for
 * `OutOfRange`, abort the whole attempt because one of the request's amounts leaves the Daml `Decimal` range.
 */
export interface DryRunSkip<Request> {
  request: Request;
  reason: PoolSkipReason | 'OutOfRange';
}

/**
 * Returns a dry run that runs the pool's checks off-ledger over requests in arrival order, from the state the requests
 * of earlier calls left, and returns those the pool would skip or abort on. The pool skips a request past its deadline
 * before its other checks. Each settled request changes the state for the next one. A skipped request leaves the state
 * unchanged, as on ledger, so leaving it out of the attempt changes nothing for the others. A check that throws a
 * `DecimalRangeError` marks where the pool's arithmetic aborts.
 */
export function createSettlementDryRun<State, Request>(
  state: State,
  getDeadline: (request: Request) => string,
  dryRunRequest: (state: State, request: Request) => DryRunOutcome<State>,
) {
  return (requests: readonly Request[]) => {
    const skipped: DryRunSkip<Request>[] = [];
    for (const request of requests) {
      try {
        const outcome: DryRunOutcome<State> =
          Date.parse(getDeadline(request)) <= Date.now()
            ? { outcome: 'skipped', reason: 'Expired' }
            : dryRunRequest(state, request);
        if (outcome.outcome === 'skipped') skipped.push({ request, reason: outcome.reason });
        else state = outcome.state;
      } catch (error) {
        if (!(error instanceof DecimalRangeError)) throw error;
        skipped.push({ request, reason: 'OutOfRange' });
      }
    }
    return skipped;
  };
}
