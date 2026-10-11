import type { DepositRequest, LiquidityStatus, WithdrawalRequest } from './liquidity.js';
import type { Swap, SwapStatus } from './swap.js';

export type RequestType = 'swap' | 'deposit' | 'withdraw';

/** A caller's request, tagged with its kind. */
export type TaggedRequest =
  | { type: 'swap'; request: Swap }
  | { type: 'deposit'; request: DepositRequest }
  | { type: 'withdraw'; request: WithdrawalRequest };

/** One page across the caller's swap, deposit and withdrawal requests, newest first. */
export interface Activity {
  items: readonly TaggedRequest[];
  /** Null on the last page; otherwise pass it as `cursor` to request the next page. */
  nextCursor: string | null;
}

export interface ActivityQuery {
  status?: SwapStatus | LiquidityStatus;
  /** When true, excludes terminal outcomes and PREPARED requests past their settlement deadline. */
  unfinished?: boolean;
  /** Between 1 and 100. */
  limit?: number;
  cursor?: string;
}
