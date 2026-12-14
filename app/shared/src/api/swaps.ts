import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { DECIMAL, decimalToUnits, positiveAmount, tokenPrecision } from './amounts.js';
import { contractIdText, toTimestampMicros } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';
import * as requests from './liquidity-requests.js';
import { getPreparationTimeRemaining } from './party.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';
export const VENUE_DELEGATION_TEMPLATE = 'VenueDelegation:VenueDelegation';
export const REQUEST_SWAP_CHOICE = 'PoolAccess_RequestSwap';

const durationMs = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const epochMs = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

/** Advances a venue time sample with the local monotonic clock. */
export function createVenueClock(reportedAtMs: number): () => number {
  const sampledAt = performance.now();
  return () => reportedAtMs + Math.floor(performance.now() - sampledAt);
}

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

type DeadlineRange = Pick<SwapSnapshot, 'minDeadlineMs' | 'maxDeadlineMs'>;

export interface SwapAuthorization extends DeadlineRange {
  poolId: string;
  wallet: 'snap' | 'cip103';
  command: requests.LiquidityWalletCommand;
  instruments: { base: requests.PoolInstrument; quote: requests.PoolInstrument };
}

export const getSwapInputInstrument = (
  instruments: SwapAuthorization['instruments'],
  direction: SwapTerms['direction'],
) => (direction === 'BaseToQuote' ? instruments.base : instruments.quote);

export const swapDeadlineMessage = 'The settlement deadline is outside the signing window. Review the swap again.';

export function isSwapDeadlineInRange(
  deadline: string,
  { minDeadlineMs, maxDeadlineMs }: DeadlineRange,
  nowMs = Date.now(),
) {
  const remaining = getPreparationTimeRemaining(deadline, nowMs);
  const integers = Number.isSafeInteger(minDeadlineMs) && Number.isSafeInteger(maxDeadlineMs);
  return integers && minDeadlineMs > 0 && minDeadlineMs <= remaining && remaining <= maxDeadlineMs;
}

export const SwapDispatch = Type.Object(
  { poolId: contractIdText, grantCid: contractIdText, settlementDeadline: Type.String({ format: 'date-time' }) },
  { additionalProperties: false },
);
export type SwapDispatch = Static<typeof SwapDispatch>;

export const SwapSnapPrepare = Type.Object(
  {
    poolId: contractIdText,
    grantCid: contractIdText,
    terms: Type.Object(
      {
        ...SwapTerms.properties,
        requestId: requests.LiquidityRequestPath.properties.requestId,
        settlementDeadline: SwapDispatch.properties.settlementDeadline,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type SwapSnapPrepare = Static<typeof SwapSnapPrepare>;

export interface SnapSwapPreparation extends Omit<SwapAuthorization, 'wallet' | 'instruments'> {
  outcome: 'prepared';
  requestId: string;
  terms: SwapTerms;
  inputHoldingCid: string;
  snap: requests.SnapPreparation;
}

const createRegistryArgs = () => ({ context: { values: {} }, meta: { values: {} } });

export function createSwapExercise(
  command: requests.LiquidityWalletCommand,
  terms: SwapTerms,
  inputHoldingCid: string,
) {
  const { grantTemplateId: templateId, grantContractId: contractId, configCid } = command;
  const args = createRegistryArgs();
  const choiceArgument = { inputHoldingCid, configCid, terms, inputAllocationArgs: args, outputAllocationArgs: args };
  return { ExerciseCommand: { templateId, contractId, choice: REQUEST_SWAP_CHOICE, choiceArgument } };
}

export const SwapStatusQuery = Type.Pick(SwapDispatch, ['grantCid'], { additionalProperties: false });
export type SwapStatusQuery = Static<typeof SwapStatusQuery>;

export const SwapRequestStatus = Type.Object({
  outcome: Type.Union([Type.Literal('confirmed'), Type.Literal('pending'), Type.Literal('expired')]),
  requestId: Type.String(),
});
export type SwapRequestStatus = Static<typeof SwapRequestStatus>;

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
