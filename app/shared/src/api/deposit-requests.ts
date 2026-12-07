import { Type, type Static } from '@sinclair/typebox';
import { POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import { createNonBlank } from './helpers.js';
import type { PoolSummary } from './onboarding.js';

const UUID_LENGTH = 36;
const depositRequestId = Type.String({ format: 'uuid', minLength: UUID_LENGTH, maxLength: UUID_LENGTH });
export const DepositRequestPath = Type.Object({
  requestId: depositRequestId,
});
export type DepositRequestPath = Static<typeof DepositRequestPath>;

export const DepositRequestListQuery = Type.Object(
  {
    cursor: Type.Optional(depositRequestId),
    search: Type.Optional(Type.String({ maxLength: 500, pattern: String.raw`^[^\u0000]*$` })),
  },
  { additionalProperties: false },
);
export type DepositRequestListQuery = Static<typeof DepositRequestListQuery>;

const depositAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
export const DepositRequestInput = Type.Object(
  { poolId: createNonBlank(500), baseAmount: depositAmount, quoteAmount: depositAmount },
  { additionalProperties: false },
);
export type DepositRequestInput = Static<typeof DepositRequestInput>;

/** Identifies equivalent deposit terms across retries, including amounts with different trailing zeros. */
export function getDepositTermsKey({ poolId, baseAmount, quoteAmount }: DepositRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(baseAmount)), String(decimalToUnits(quoteAmount))]);
}

export interface DepositRequest extends DepositRequestInput {
  requestId: string;
  traderAccountId: string;
  createdAt: string;
}

export interface DepositRequestPage {
  items: DepositRequest[];
  /** Pass to the next list call with the same search to read older requests. */
  nextCursor: string | null;
  /** Current delegated pools, including their display names and asset symbols. */
  pools: PoolSummary[];
}
