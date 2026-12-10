import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { bytesToHex } from '../bytes.js';
import { DECIMAL, decimalToUnits, positiveAmount, tokenPrecision } from './amounts.js';
import {
  contractIdText,
  createEmptyRegistryArgs,
  createPoolRequestExercise,
  toTimestampMicros,
  type DisclosedContract,
} from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';
import {
  LiquidityRequestListQuery,
  LiquidityRequestPath,
  type LiquidityWalletCommand,
  type PoolInstrument,
  type PreparedSubmission,
  type SnapPreparation,
} from './liquidity-requests.js';
import type { PoolSummary } from './onboarding.js';
import { getPreparationTimeRemaining } from './party.js';

export const POOL_STATE_TEMPLATE = 'Pool:PoolState';
export const VENUE_DELEGATION_TEMPLATE = 'VenueDelegation:VenueDelegation';
export const REQUEST_SWAP_CHOICE = 'PoolAccess_RequestSwap';
export const ALLOCATION_SENDER_SIDE = 'SenderSide';
export const ALLOCATION_WITHDRAW_CHOICE = 'Allocation_Withdraw';
export const ALLOCATION_INTERFACE_ID = '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';

const durationMs = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const epochMs = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const isVenueTime = (value: unknown): value is number => Value.Check(epochMs, value);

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
  const deadline = toTimestampMicros(terms.settlementDeadline);
  return `swap:${[terms.requestId, terms.direction, ...amounts, deadline].join(':')}`;
}

export interface SwapAuthorization extends Pick<SwapSnapshot, 'poolId' | 'minDeadlineMs' | 'maxDeadlineMs'> {
  wallet: 'snap' | 'cip103';
  command: LiquidityWalletCommand;
  instruments: { base: PoolInstrument; quote: PoolInstrument };
}

export function getSwapInputInstrument(
  instruments: SwapAuthorization['instruments'],
  direction: SwapTerms['direction'],
) {
  return direction === 'BaseToQuote' ? instruments.base : instruments.quote;
}

export const swapDeadlineMessage = 'The settlement deadline is outside the signing window. Review the swap again.';

export function isSwapDeadlineInRange(
  settlementDeadline: string,
  { minDeadlineMs, maxDeadlineMs }: Pick<SwapAuthorization, 'minDeadlineMs' | 'maxDeadlineMs'>,
  nowMs = Date.now(),
): boolean {
  const remaining = getPreparationTimeRemaining(settlementDeadline, nowMs);
  return (
    Number.isSafeInteger(minDeadlineMs) &&
    Number.isSafeInteger(maxDeadlineMs) &&
    minDeadlineMs > 0 &&
    minDeadlineMs <= remaining &&
    remaining <= maxDeadlineMs
  );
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
        requestId: LiquidityRequestPath.properties.requestId,
        settlementDeadline: SwapDispatch.properties.settlementDeadline,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type SwapSnapPrepare = Static<typeof SwapSnapPrepare>;

export interface SnapSwapPreparation
  extends Pick<SwapAuthorization, 'poolId' | 'command' | 'minDeadlineMs' | 'maxDeadlineMs'> {
  outcome: 'prepared';
  requestId: string;
  terms: SwapTerms;
  inputHoldingCid: string;
  snap: SnapPreparation;
}

export function createSwapExercise(command: LiquidityWalletCommand, terms: SwapTerms, inputHoldingCid: string) {
  const args = createEmptyRegistryArgs();
  return createPoolRequestExercise(command, REQUEST_SWAP_CHOICE, terms, {
    inputHoldingCid,
    inputAllocationArgs: args,
    outputAllocationArgs: args,
  });
}

export const SwapStatusQuery = Type.Pick(SwapDispatch, ['grantCid'], { additionalProperties: false });
export type SwapStatusQuery = Static<typeof SwapStatusQuery>;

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

export const SwapListQuery = Type.Object(
  { ...LiquidityRequestListQuery.properties, cursor: Type.Optional(contractIdText) },
  { additionalProperties: false },
);
export type SwapListQuery = Static<typeof SwapListQuery>;

export interface SwapRequestPage {
  items: SwapRequest[];
  nextCursor: string | null;
}

export interface OwnSwapRequestPage extends SwapRequestPage {
  reportedAtMs: number;
  requiresParty?: true;
}

export interface OperatorSwapRequestPage extends SwapRequestPage {
  pools: PoolSummary[];
}

export const SwapRecoveryQuery = Type.Object(
  { inputAllocation: contractIdText, leg: Type.Union([Type.Literal('input'), Type.Literal('output')]) },
  { additionalProperties: false },
);
export type SwapRecoveryQuery = Static<typeof SwapRecoveryQuery>;

export const SwapRecoveryStatus = Type.Object({
  ...SwapRecoveryQuery.properties,
  allocationCid: contractIdText,
  outcome: Type.Union([Type.Literal('pending'), Type.Literal('confirmed')]),
});
export type SwapRecoveryStatus = Static<typeof SwapRecoveryStatus>;

export interface SwapRecovery extends SwapRecoveryQuery {
  reportedAtMs: number;
  allocationInterfaceId: string;
  synchronizerId: string;
  disclosedContract: DisclosedContract;
}

export interface SwapRecoveryPreparation extends SwapRecovery {
  commandId: Awaited<ReturnType<typeof toSwapRecoveryCommandId>>;
  snap: PreparedSubmission;
}

export function verifySwapRecovery(
  recovery: SwapRecovery,
  reviewed: SwapRequest,
  leg: SwapRecovery['leg'],
  partyId: string,
  venueTimeMs = recovery.reportedAtMs,
): string {
  const input = leg === 'input';
  const contractId = input ? reviewed.inputAllocation : reviewed.outputAllocation;
  if (
    reviewed.partyId !== partyId ||
    reviewed.swapId !== toSwapSettlementId(reviewed.terms) ||
    reviewed.inputAllocation === reviewed.outputAllocation ||
    recovery.inputAllocation !== reviewed.inputAllocation ||
    recovery.leg !== leg ||
    recovery.disclosedContract.contractId !== contractId ||
    !recovery.disclosedContract.createdEventBlob ||
    !recovery.synchronizerId ||
    !isVenueTime(venueTimeMs) ||
    !(Date.parse(reviewed.terms.settlementDeadline) < venueTimeMs) ||
    (input ? reviewed.inputReturned : reviewed.outputReleased)
  )
    throw new Error('Refresh swap activity to check which allocations can be withdrawn.');
  return contractId;
}

/** Both wallets reuse the same command ID when retrying the withdrawal of an allocation. */
export async function toSwapRecoveryCommandId(contractId: string): Promise<`withdraw-swap-${string}`> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(contractId));
  return `withdraw-swap-${bytesToHex(new Uint8Array(digest))}`;
}

export function createSwapRecoveryExercise(allocationInterfaceId: string, contractId: string, partyId: string) {
  return {
    ExerciseCommand: {
      templateId: allocationInterfaceId,
      contractId,
      choice: ALLOCATION_WITHDRAW_CHOICE,
      choiceArgument: { actors: [partyId], extraArgs: createEmptyRegistryArgs() },
    },
  };
}
