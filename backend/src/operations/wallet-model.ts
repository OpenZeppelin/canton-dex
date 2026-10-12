import type { StaticDecode } from 'typebox';
import type { Family } from '../platform/families.js';
import { storedEnum, storedInt, storedList, storedNullableText, storedObject, storedText } from '../platform/stored.js';
import { Instrument, SigningPayload as ParticipantSigningPayload, type PublicSigningFields } from '../tokens/model.js';
export const DIRECTIONS = ['BaseToQuote', 'QuoteToBase'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const SWAP_STATUSES = [
  'PREPARED',
  'SUBMITTING',
  'UNRESOLVED',
  'READY',
  'BLOCKED',
  'SETTLING',
  'SETTLED',
  'EXPIRED',
  'WITHDRAWING',
  'WITHDRAWAL_UNRESOLVED',
  'WITHDRAWN',
  'FAILED',
  'CANCELLING',
  'CANCELLED',
] as const;
export type SwapStatus = (typeof SWAP_STATUSES)[number];

/** Maximum quote slippage tolerance, in basis points. */
export const MAX_SLIPPAGE_BPS = 5_000;

/** The signed action: request submission or allocation withdrawal after the deadline. */
export type SwapAction = 'SUBMIT' | 'WITHDRAW';

export interface SwapQuoteInput {
  readonly poolId: string;
  readonly direction: Direction;
  readonly amountIn: string;
  readonly slippageBps: number;
}

/** Fields shared by swap quotes and stored request terms. */
const TRADE = {
  poolId: storedText,
  poolName: storedText,
  trader: storedText,
  direction: storedEnum(DIRECTIONS),
  inputInstrument: Instrument,
  outputInstrument: Instrument,
  amountIn: storedText,
  expectedOut: storedText,
  feeAmount: storedText,
  minOut: storedText,
};

export const SwapQuote = storedObject({
  quoteId: storedText,
  ...TRADE,
  slippageBps: storedInt,
  stateId: storedText,
  quoteExpiresAt: storedText,
  settlementDeadline: storedText,
});
export type SwapQuote = StaticDecode<typeof SwapQuote>;

export interface PrepareSwapInput {
  readonly quoteId: string;
  readonly minOut: string;
  /** Nanoseconds since the epoch; preparation requires microsecond precision. */
  readonly settlementDeadline: bigint;
}

export interface Submission {
  readonly preparationId: string;
  readonly signature: string;
}

/** Swap terms stored on the request row. */
export const SwapTerms = storedObject({ ...TRADE, settlementDeadline: storedText });
export type SwapTerms = StaticDecode<typeof SwapTerms>;

export type SwapPreparation = Omit<WalletPreparation<'swap'>, 'family' | 'requestId' | 'action' | 'recoveryEffects'> & {
  readonly swapId: string;
  readonly action: SwapAction;
};

export type Swap = SwapTerms &
  Omit<WalletRequest<'swap'>, 'family' | 'requestId' | 'terms' | 'result' | 'canRecover'> & {
    readonly swapId: string;
    readonly amountOut: string | null;
    readonly canWithdraw: boolean;
  };

export interface SwapActivity {
  readonly items: readonly Swap[];
  readonly nextCursor: string | null;
}

/** Stored swap and signing data used for submission and recovery. */
export type SwapPending = Omit<WalletPending<'swap'>, 'request' | 'action' | 'signing'> & {
  readonly swap: Swap;
  readonly action: SwapAction;
  readonly signing: ParticipantSigningPayload;
};

export type SwapConfirmation = Omit<WalletConfirmation<'swap'>, 'result'> & {
  readonly amountOut: string | null;
};

/** A page boundary of the caller's history: the creation time and id of the last item read. */
export interface Before {
  readonly createdAt: string;
  readonly id: string;
}

export const KINDS = ['DEPOSIT', 'WITHDRAW'] as const;
export type Kind = (typeof KINDS)[number];
export const MODES = ['INITIAL', 'PROPORTIONAL'] as const;
export type Mode = (typeof MODES)[number];
export type LiquidityAction = 'SUBMIT' | 'RECOVER';
export const LIQUIDITY_STATUSES = [
  'PREPARED',
  'SUBMITTING',
  'UNRESOLVED',
  'READY',
  'BLOCKED',
  'SETTLING',
  'SETTLED',
  'EXPIRED',
  'RECOVERING',
  'RECOVERY_UNRESOLVED',
  'RECOVERED',
  'FAILED',
  'CANCELLING',
  'CANCELLED',
] as const;
export type LiquidityStatus = (typeof LIQUIDITY_STATUSES)[number];
/** `RELEASE_PERMISSION` withdraws a receipt authorization and returns no funds. */
export const RECOVERY_KINDS = ['RETURN_FUNDS', 'RELEASE_PERMISSION'] as const;

export interface DepositQuoteInput {
  readonly poolId: string;
  readonly maxBaseAmount: string;
  readonly maxQuoteAmount: string;
  readonly slippageBps: number;
}

export interface WithdrawalQuoteInput {
  readonly poolId: string;
  readonly lpAmount: string;
  readonly slippageBps: number;
}

const POOL = {
  poolId: storedText,
  poolName: storedText,
  trader: storedText,
  baseInstrument: Instrument,
  quoteInstrument: Instrument,
  lpInstrument: Instrument,
};

const DEPOSIT = {
  ...POOL,
  mode: storedEnum(MODES),
  maxBaseAmount: storedText,
  maxQuoteAmount: storedText,
  expectedBaseAmount: storedText,
  expectedQuoteAmount: storedText,
  expectedBaseRefund: storedText,
  expectedQuoteRefund: storedText,
  expectedLpOut: storedText,
  minLpOut: storedText,
  minRatio: storedText,
  maxRatio: storedText,
  /** LP locked in the pool and never minted; null on a proportional deposit. */
  initialMinimumLp: storedNullableText,
};

const WITHDRAWAL = {
  ...POOL,
  lpAmount: storedText,
  expectedBaseOut: storedText,
  expectedQuoteOut: storedText,
  minBaseOut: storedText,
  minQuoteOut: storedText,
};

export const DepositTerms = storedObject({ ...DEPOSIT, settlementDeadline: storedText });
export type DepositTerms = StaticDecode<typeof DepositTerms>;
export const WithdrawalTerms = storedObject({ ...WITHDRAWAL, settlementDeadline: storedText });
export type WithdrawalTerms = StaticDecode<typeof WithdrawalTerms>;
export type LiquidityTerms = DepositTerms | WithdrawalTerms;

const QUOTE = {
  slippageBps: storedInt,
  stateId: storedText,
  quoteExpiresAt: storedText,
  settlementDeadline: storedText,
};

/**
 * Estimated deposit amounts, with an LP output minimum and ratio bounds from quote slippage.
 * Preparation uses the trader's approved limits.
 */
export const DepositQuote = storedObject({ quoteId: storedText, ...DEPOSIT, ...QUOTE });
export type DepositQuote = StaticDecode<typeof DepositQuote>;
export const WithdrawalQuote = storedObject({ quoteId: storedText, ...WITHDRAWAL, ...QUOTE });
export type WithdrawalQuote = StaticDecode<typeof WithdrawalQuote>;

export interface PrepareDepositInput {
  readonly quoteId: string;
  readonly minLpOut: string;
  readonly minRatio: string;
  readonly maxRatio: string;
  /** Nanoseconds since the epoch. */
  readonly settlementDeadline: bigint;
}

export interface PrepareWithdrawalInput {
  readonly quoteId: string;
  readonly minBaseOut: string;
  readonly minQuoteOut: string;
  /** Nanoseconds since the epoch. */
  readonly settlementDeadline: bigint;
}

export const DepositResult = storedObject({
  actualBaseIn: storedText,
  actualQuoteIn: storedText,
  actualBaseRefund: storedText,
  actualQuoteRefund: storedText,
  actualLpOut: storedText,
});
export type DepositResult = StaticDecode<typeof DepositResult>;

export const WithdrawalResult = storedObject({
  actualLpBurned: storedText,
  actualBaseOut: storedText,
  actualQuoteOut: storedText,
});
export type WithdrawalResult = StaticDecode<typeof WithdrawalResult>;
export type LiquidityResult = DepositResult | WithdrawalResult;

export const RecoveryEffect = storedObject({
  allocationCid: storedText,
  instrument: Instrument,
  amount: storedText,
  kind: storedEnum(RECOVERY_KINDS),
});
export type RecoveryEffect = StaticDecode<typeof RecoveryEffect>;

/** The opaque transaction remains in the backend; wallets sign its participant hash. */
export const WalletSigning = storedObject({
  ...ParticipantSigningPayload.properties,
  recoveryEffects: storedList(RecoveryEffect),
});
export type WalletSigning = StaticDecode<typeof WalletSigning>;

export type LiquidityPreparation = Omit<WalletPreparation<'deposit' | 'withdraw'>, 'family'>;

export type LiquidityRequest = Omit<WalletRequest<'deposit' | 'withdraw'>, 'family'> & {
  readonly kind: Kind;
};

export interface LiquidityActivity {
  readonly items: readonly LiquidityRequest[];
  readonly nextCursor: string | null;
}

export type LiquidityPending = Omit<WalletPending<'deposit' | 'withdraw'>, 'request'> & {
  readonly request: LiquidityRequest;
};

export type LiquidityConfirmation = Omit<WalletConfirmation<'deposit' | 'withdraw'>, never>;

export interface Position {
  readonly poolId: string;
  readonly poolName: string;
  readonly baseInstrument: Instrument;
  readonly quoteInstrument: Instrument;
  readonly lpInstrument: Instrument;
  readonly availableLp: string;
  readonly allocatedLp: string;
  readonly totalLp: string;
  readonly lpTokenSupply: string;
  readonly share: string;
  readonly baseValue: string;
  readonly quoteValue: string;
}

export interface Positions {
  readonly items: readonly Position[];
  readonly asOfOffset: bigint;
}

export function isDepositTerms(terms: LiquidityTerms): terms is DepositTerms {
  return 'mode' in terms;
}

export function kindOf(terms: LiquidityTerms): Kind {
  return isDepositTerms(terms) ? 'DEPOSIT' : 'WITHDRAW';
}

/** The settlement queue of a request kind. */
export function familyOf(kind: Kind): Family {
  return kind === 'DEPOSIT' ? 'deposit' : 'withdraw';
}

export type WalletFamily = 'swap' | 'deposit' | 'withdraw';
export type WalletTerms<F extends WalletFamily = WalletFamily> = F extends 'swap'
  ? SwapTerms
  : F extends 'deposit'
    ? DepositTerms
    : WithdrawalTerms;
export type WalletQuote<F extends WalletFamily = WalletFamily> = F extends 'swap'
  ? SwapQuote
  : F extends 'deposit'
    ? DepositQuote
    : WithdrawalQuote;
/** Pairs each request family with its quote input. */
export type WalletQuoteOperation =
  | { readonly family: 'swap'; readonly input: SwapQuoteInput }
  | { readonly family: 'deposit'; readonly input: DepositQuoteInput }
  | { readonly family: 'withdraw'; readonly input: WithdrawalQuoteInput };
export type WalletApprovalOperation =
  | { readonly family: 'swap'; readonly input: PrepareSwapInput }
  | { readonly family: 'deposit'; readonly input: PrepareDepositInput }
  | { readonly family: 'withdraw'; readonly input: PrepareWithdrawalInput };
export type WalletTermsOperation =
  | { readonly family: 'swap'; readonly terms: SwapTerms }
  | { readonly family: 'deposit'; readonly terms: DepositTerms }
  | { readonly family: 'withdraw'; readonly terms: WithdrawalTerms };
export type WalletQuoteRecord =
  | { readonly family: 'swap'; readonly quote: SwapQuote }
  | { readonly family: 'deposit'; readonly quote: DepositQuote }
  | { readonly family: 'withdraw'; readonly quote: WithdrawalQuote };

export type WalletResult<F extends WalletFamily = WalletFamily> = F extends 'swap'
  ? { readonly amountOut: string | null }
  : F extends 'deposit'
    ? DepositResult
    : WithdrawalResult;
export type WalletStatus<F extends WalletFamily = WalletFamily> = F extends 'swap' ? SwapStatus : LiquidityStatus;

/** The durable wallet request. Domain DTOs are projections of this record. */
export type WalletRequest<F extends WalletFamily = WalletFamily> = F extends WalletFamily
  ? {
      readonly family: F;
      readonly requestId: string;
      readonly quoteId: string;
      readonly terms: WalletTerms<F>;
      readonly status: WalletStatus<F>;
      readonly arrivalSequence: bigint | null;
      readonly createdAt: string;
      readonly submittedAt: string | null;
      readonly updatedAt: string;
      readonly settlementId: string | null;
      readonly result: WalletResult<F> | null;
      readonly allocationCids: readonly string[];
      readonly updateId: string | null;
      readonly errorCode: string | null;
      readonly error: string | null;
      readonly canRecover: boolean;
    }
  : never;

export type WalletPending<F extends WalletFamily = WalletFamily> = F extends WalletFamily
  ? {
      readonly request: WalletRequest<F>;
      readonly accountId: string;
      readonly preparationId: string;
      readonly commandId: string;
      readonly action: 'SUBMIT' | 'RECOVER';
      readonly signing: WalletSigning;
      readonly signature: string | null;
      readonly beginOffset: bigint;
    }
  : never;

export type WalletObservation<F extends WalletFamily = WalletFamily> = Pick<
  WalletPending<F>,
  'request' | 'preparationId' | 'beginOffset'
>;

export type WalletConfirmation<F extends WalletFamily = WalletFamily> = F extends WalletFamily
  ? {
      readonly status: WalletStatus<F>;
      readonly allocationCids: readonly string[];
      readonly result: WalletResult<F> | null;
      readonly updateId: string;
      readonly offset: bigint;
      readonly confirmedAt: string;
      readonly cancellationReason?: string;
    }
  : never;

export type WalletPreparation<F extends WalletFamily = WalletFamily> = F extends WalletFamily
  ? PublicSigningFields & {
      readonly family: F;
      readonly preparationId: string;
      readonly requestId: string;
      readonly action: 'SUBMIT' | 'RECOVER';
      readonly terms: WalletTerms<F>;
      readonly recoveryEffects: readonly RecoveryEffect[];
    }
  : never;
export interface WalletActivity<F extends WalletFamily = WalletFamily> {
  readonly items: readonly WalletRequest<F>[];
  readonly nextCursor: string | null;
}

export function swapView(request: WalletRequest<'swap'>): Swap {
  const { family: _family, requestId, terms, result, canRecover, ...progress } = request;
  return { ...terms, ...progress, swapId: requestId, amountOut: result?.amountOut ?? null, canWithdraw: canRecover };
}

export function liquidityView(request: WalletRequest<'deposit' | 'withdraw'>): LiquidityRequest {
  const { family, ...progress } = request;
  return { ...progress, kind: family === 'deposit' ? 'DEPOSIT' : 'WITHDRAW' };
}
