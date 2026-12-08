import { Type, type Static } from '@sinclair/typebox';
import { POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import { createNonBlank } from './helpers.js';
import type { LiquidityRequestPage, LiquidityRequestRecord } from './liquidity-requests.js';

/** The highest tolerance a trader may sign: a payout may settle at most half below its estimate. */
export const MAX_TOLERANCE_BPS = 5_000;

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

export interface WithdrawalRequest extends WithdrawalRequestInput, LiquidityRequestRecord {
  status: WithdrawalStatus;
}

export type WithdrawalRequestPage = LiquidityRequestPage<WithdrawalRequest>;
