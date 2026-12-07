import { Type, type Static } from '@sinclair/typebox';
import { POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import { createNonBlank } from './helpers.js';
import type { PoolSummary } from './onboarding.js';

const UUID_LENGTH = 36;
const withdrawalRequestId = Type.String({ format: 'uuid', minLength: UUID_LENGTH, maxLength: UUID_LENGTH });

/** The highest tolerance a trader may sign: a payout may settle at most half below its estimate. */
export const MAX_TOLERANCE_BPS = 5_000;

/** How long a signed withdrawal stays settleable before the trader can recover the LP. */
export const WITHDRAWAL_DEADLINE_MS = 15 * 60_000;

export const WithdrawalRequestPath = Type.Object({ requestId: withdrawalRequestId });
export type WithdrawalRequestPath = Static<typeof WithdrawalRequestPath>;

export const WithdrawalRequestListQuery = Type.Object(
  {
    cursor: Type.Optional(withdrawalRequestId),
    search: Type.Optional(Type.String({ maxLength: 500, pattern: String.raw`^[^\u0000]*$` })),
  },
  { additionalProperties: false },
);
export type WithdrawalRequestListQuery = Static<typeof WithdrawalRequestListQuery>;

export const WithdrawalRequestInput = Type.Object(
  {
    poolId: createNonBlank(500),
    lpAmount: Type.String({ pattern: POSITIVE_DECIMAL.source }),
    toleranceBps: Type.Integer({ minimum: 0, maximum: MAX_TOLERANCE_BPS }),
  },
  { additionalProperties: false },
);
export type WithdrawalRequestInput = Static<typeof WithdrawalRequestInput>;

/** Identifies equivalent withdrawal terms across retries, including amounts with different trailing zeros. */
export function getWithdrawalTermsKey({ poolId, lpAmount, toleranceBps }: WithdrawalRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(lpAmount)), toleranceBps]);
}

/** Where a withdrawal request stands. Unsigned: the wallet has signed nothing and the ledger holds nothing for it. */
export type WithdrawalStatus = 'UNSIGNED';

export interface WithdrawalRequest extends WithdrawalRequestInput {
  requestId: string;
  traderAccountId: string;
  status: WithdrawalStatus;
  createdAt: string;
}

export interface WithdrawalRequestPage {
  items: WithdrawalRequest[];
  /** Pass to the next list call with the same search to read older requests. */
  nextCursor: string | null;
  /** Current delegated pools, including their display names and asset symbols. */
  pools: PoolSummary[];
}
