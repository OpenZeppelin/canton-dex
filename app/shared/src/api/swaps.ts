import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { positiveAmount, tokenPrecision } from './amounts.js';
import { contractIdText } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';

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
