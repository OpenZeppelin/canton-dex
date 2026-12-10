import { Type, type Static } from '@sinclair/typebox';
import { positiveAmount, tokenPrecision } from './amounts.js';
import { contractIdText } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';

const durationMs = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export const SwapSnapshotQuery = Type.Object({ poolId: contractIdText }, { additionalProperties: false });
export type SwapSnapshotQuery = Static<typeof SwapSnapshotQuery>;

/**
 * The venue returns this pool data to traders with an active grant.
 * At review, the client measures both deadline limits from the time it receives the snapshot.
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
  },
  { additionalProperties: false },
);
export type SwapSnapshot = Static<typeof SwapSnapshot>;
