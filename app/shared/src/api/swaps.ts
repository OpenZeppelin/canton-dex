import { Type, type Static } from '@sinclair/typebox';
import { DAML_DECIMAL_PLACES, POSITIVE_DECIMAL } from './amounts.js';
import { createNonBlank } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';

const contractId = createNonBlank(500);
const reserve = Type.String({ pattern: POSITIVE_DECIMAL.source });
const precision = Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES });
const durationMs = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

export const SwapSnapshotQuery = Type.Object({ poolId: contractId }, { additionalProperties: false });
export type SwapSnapshotQuery = Static<typeof SwapSnapshotQuery>;

/**
 * The venue returns this pool data to traders with an active grant.
 * At review, the client measures both deadline limits from the time it receives the snapshot.
 */
export const SwapSnapshot = Type.Object(
  {
    poolId: contractId,
    stateCid: contractId,
    disclosedState: Type.Object({
      contractId,
      templateId: Type.String({ pattern: `^[^:]+:${POOL_STATE_TEMPLATE}$` }),
      createdEventBlob: Type.String({ minLength: 1 }),
    }),
    baseReserve: reserve,
    quoteReserve: reserve,
    baseDecimals: precision,
    quoteDecimals: precision,
    feeBps: Type.Integer({ minimum: 0, exclusiveMaximum: BASIS_POINTS }),
    minDeadlineMs: durationMs,
    maxDeadlineMs: durationMs,
  },
  { additionalProperties: false },
);
export type SwapSnapshot = Static<typeof SwapSnapshot>;
