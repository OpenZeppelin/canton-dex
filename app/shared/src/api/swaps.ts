import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { DECIMAL, decimalToUnits, positiveAmount, tokenPrecision } from './amounts.js';
import { contractIdText, toTimestampMicros } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';
export const REQUEST_SWAP_CHOICE = 'PoolAccess_RequestSwap';
export const ALLOCATION_WITHDRAW_CHOICE = 'Allocation_Withdraw';
export const ALLOCATION_INTERFACE_ID = '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';

const durationMs = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const epochMs = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const SwapSnapshotQuery = Type.Object({ poolId: contractIdText }, { additionalProperties: false });
export type SwapSnapshotQuery = Static<typeof SwapSnapshotQuery>;

/**
 * The venue returns this pool data to traders with an active grant. `reportedAtMs` is the venue's clock when it read the
 * pool, in epoch milliseconds: the client measures the deadline range from it, so a wrong browser clock cannot move the
 * settlement deadline.
 */
export const SwapSnapshot = Type.Object(
  {
    poolId: contractIdText,
    stateCid: contractIdText,
    disclosedState: Type.Object({
      contractId: contractIdText,
      templateId: Type.String({ pattern: `^[^:]+:${POOL_STATE_TEMPLATE}$` }),
      createdEventBlob: Type.String({ minLength: 1 }),
    }),
    baseReserve: positiveAmount,
    quoteReserve: positiveAmount,
    baseDecimals: tokenPrecision,
    quoteDecimals: tokenPrecision,
    feeBps: Type.Integer({ minimum: 0, exclusiveMaximum: BASIS_POINTS }),
    minDeadlineMs: durationMs,
    maxDeadlineMs: durationMs,
    reportedAtMs: epochMs,
  },
  { additionalProperties: false },
);
export type SwapSnapshot = Static<typeof SwapSnapshot>;

/** Whether the venue's response is a swap snapshot of this pool whose disclosure and deadline range are consistent. */
export function isSwapSnapshotFor(poolId: string, value: unknown): value is SwapSnapshot {
  return (
    Value.Check(SwapSnapshot, value) &&
    value.poolId === poolId &&
    value.disclosedState.contractId === value.stateCid &&
    value.minDeadlineMs <= value.maxDeadlineMs
  );
}

export const SwapTerms = Type.Object({
  requestId: Type.String({ minLength: 1 }),
  direction: Type.Union([Type.Literal('BaseToQuote'), Type.Literal('QuoteToBase')]),
  amountIn: positiveAmount,
  minOut: Type.String({ pattern: DECIMAL.source }),
  settlementDeadline: Type.String(),
});
export type SwapTerms = Static<typeof SwapTerms>;

/** Both allocations carry this settlement ID, computed by Lib.Swap.swapId from the signed terms. */
export function toSwapSettlementId(terms: SwapTerms): `swap:${string}` {
  const amounts = [terms.amountIn, terms.minOut].map(decimalToUnits);
  return `swap:${[terms.requestId, terms.direction, ...amounts, toTimestampMicros(terms.settlementDeadline)].join(':')}`;
}

export interface SwapRequest {
  inputAllocation: string;
  outputAllocation: string;
  partyId: string;
  poolId: string;
  grantCid: string;
  swapId: string;
  terms: SwapTerms;
  createdAt: string;
  inputReturned: boolean;
  outputReleased: boolean;
}
