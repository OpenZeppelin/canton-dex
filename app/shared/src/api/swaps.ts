import { Type, type Static } from '@sinclair/typebox';
import { bytesToHex } from '../bytes.js';
import { DAML_DECIMAL_PLACES, DECIMAL, POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import {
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
export const REQUEST_SWAP_CHOICE = 'PoolAccess_RequestSwap';
export const ALLOCATION_SENDER_SIDE = 'SenderSide';
export const ALLOCATION_WITHDRAW_CHOICE = 'Allocation_Withdraw';
export const ALLOCATION_INTERFACE_ID = '#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation';

const contractId = Type.String({ maxLength: 500, pattern: String.raw`^(?=\s*\S)[^\u0000]+$` });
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

export const SwapTerms = Type.Object({
  requestId: Type.String({ minLength: 1 }),
  direction: Type.Union([Type.Literal('BaseToQuote'), Type.Literal('QuoteToBase')]),
  amountIn: reserve,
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
): boolean {
  const remaining = getPreparationTimeRemaining(settlementDeadline, Date.now());
  return (
    Number.isSafeInteger(minDeadlineMs) &&
    Number.isSafeInteger(maxDeadlineMs) &&
    minDeadlineMs > 0 &&
    minDeadlineMs <= remaining &&
    remaining <= maxDeadlineMs
  );
}

export const SwapDispatch = Type.Object(
  { poolId: contractId, grantCid: contractId, settlementDeadline: Type.String({ format: 'date-time' }) },
  { additionalProperties: false },
);
export type SwapDispatch = Static<typeof SwapDispatch>;

export const SwapSnapPrepare = Type.Object(
  {
    poolId: contractId,
    grantCid: contractId,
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
  { ...LiquidityRequestListQuery.properties, cursor: Type.Optional(contractId) },
  { additionalProperties: false },
);
export type SwapListQuery = Static<typeof SwapListQuery>;

export interface SwapRequestPage {
  items: SwapRequest[];
  nextCursor: string | null;
}
export interface OperatorSwapRequestPage extends SwapRequestPage {
  pools: PoolSummary[];
}

export const SwapRecoveryQuery = Type.Object(
  { inputAllocation: contractId, leg: Type.Union([Type.Literal('input'), Type.Literal('output')]) },
  { additionalProperties: false },
);
export type SwapRecoveryQuery = Static<typeof SwapRecoveryQuery>;

export interface SwapRecovery extends SwapRecoveryQuery {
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
    !(Date.parse(reviewed.terms.settlementDeadline) < Date.now()) ||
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
