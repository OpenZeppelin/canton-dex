import type { TransactionPreparation } from './common.js';
import type { InstrumentId } from './pool.js';

export type LiquidityKind = 'DEPOSIT' | 'WITHDRAW';

/** `INITIAL` seeds an empty pool at its configured ratio; `PROPORTIONAL` uses the current reserve ratio. */
export type DepositMode = 'INITIAL' | 'PROPORTIONAL';

export type LiquidityAction = 'SUBMIT' | 'RECOVER';

/**
 * `EXPIRED` means the settlement deadline elapsed and full allocation release is
 * unconfirmed. `CANCELLING` means venue cancellation is in progress; `CANCELLED`
 * confirms release of all allocations, with the venue reason in `errorCode`.
 * `RECOVERED` confirms full release through trader recovery. `FAILED` means the
 * submission failed without creating allocations.
 */
export type LiquidityStatus =
  | 'PREPARED'
  | 'SUBMITTING'
  | 'UNRESOLVED'
  | 'READY'
  | 'BLOCKED'
  | 'SETTLING'
  | 'SETTLED'
  | 'EXPIRED'
  | 'RECOVERING'
  | 'RECOVERY_UNRESOLVED'
  | 'RECOVERED'
  | 'FAILED'
  | 'CANCELLING'
  | 'CANCELLED';

/** Every amount in this module is a decimal string. */
export interface DepositQuoteInput {
  poolId: string;
  maxBaseAmount: string;
  maxQuoteAmount: string;
  slippageBps: number;
}

export interface WithdrawalQuoteInput {
  poolId: string;
  lpAmount: string;
  slippageBps: number;
}

interface SharedTerms {
  poolId: string;
  poolName: string;
  trader: string;
  baseInstrument: InstrumentId;
  quoteInstrument: InstrumentId;
  lpInstrument: InstrumentId;
  settlementDeadline: string;
}

export interface DepositTerms extends SharedTerms {
  mode: DepositMode;
  maxBaseAmount: string;
  maxQuoteAmount: string;
  expectedBaseAmount: string;
  expectedQuoteAmount: string;
  expectedBaseRefund: string;
  expectedQuoteRefund: string;
  expectedLpOut: string;
  minLpOut: string;
  minRatio: string;
  maxRatio: string;
  /** Permanently locked LP supply that is never minted; null for a proportional deposit. */
  initialMinimumLp: string | null;
}

export interface WithdrawalTerms extends SharedTerms {
  lpAmount: string;
  expectedBaseOut: string;
  expectedQuoteOut: string;
  minBaseOut: string;
  minQuoteOut: string;
}

interface QuoteFields {
  quoteId: string;
  stateId: string;
  quoteExpiresAt: string;
  slippageBps: number;
}

/**
 * Expected amounts are estimates; minimums and ratio bounds are proposed limits for preparation.
 * Output minimums round up to each token's precision to preserve the selected slippage tolerance.
 */
export type DepositQuote = DepositTerms & QuoteFields;
export type WithdrawalQuote = WithdrawalTerms & QuoteFields;

export interface PrepareDepositInput {
  quoteId: string;
  minLpOut: string;
  minRatio: string;
  maxRatio: string;
  settlementDeadline: string;
}

export interface PrepareWithdrawalInput {
  quoteId: string;
  minBaseOut: string;
  minQuoteOut: string;
  settlementDeadline: string;
}

/** `RELEASE_PERMISSION` withdraws an authorization to receive tokens and returns no funds. */
export type RecoveryKind = 'RETURN_FUNDS' | 'RELEASE_PERMISSION';

export interface RecoveryEffect {
  allocationCid: string;
  instrument: InstrumentId;
  amount: string;
  kind: RecoveryKind;
}

/**
 * Signing details for a transaction that creates the request's three allocations
 * or recovers its remaining allocations. The caller passes the hash to the wallet unchanged.
 */
export interface LiquidityPreparation<Terms> extends TransactionPreparation {
  requestId: string;
  action: LiquidityAction;
  terms: Terms;
  /** Empty unless `action` is `RECOVER`. */
  recoveryEffects: readonly RecoveryEffect[];
}

export type DepositPreparation = LiquidityPreparation<DepositTerms>;
export type WithdrawalPreparation = LiquidityPreparation<WithdrawalTerms>;

export interface DepositResult {
  actualBaseIn: string;
  actualQuoteIn: string;
  actualBaseRefund: string;
  actualQuoteRefund: string;
  actualLpOut: string;
}

export interface WithdrawalResult {
  actualLpBurned: string;
  actualBaseOut: string;
  actualQuoteOut: string;
}

interface LiquidityRecord<Kind extends LiquidityKind, Terms, Result> {
  requestId: string;
  quoteId: string;
  kind: Kind;
  terms: Terms;
  /** Null until a batch settles the request. */
  result: Result | null;
  status: LiquidityStatus;
  arrivalSequence: number | null;
  createdAt: string;
  submittedAt: string | null;
  updatedAt: string;
  settlementId: string | null;
  allocationCids: readonly string[];
  updateId: string | null;
  errorCode: string | null;
  error: string | null;
  canRecover: boolean;
}

export type DepositRequest = LiquidityRecord<'DEPOSIT', DepositTerms, DepositResult>;
export type WithdrawalRequest = LiquidityRecord<'WITHDRAW', WithdrawalTerms, WithdrawalResult>;
export type LiquidityRequest = DepositRequest | WithdrawalRequest;

export interface LiquidityActivity<Request extends LiquidityRequest> {
  items: readonly Request[];
  nextCursor: string | null;
}

export interface LiquidityActivityQuery {
  status?: LiquidityStatus;
  limit?: number;
  cursor?: string;
}

/** `allocatedLp` counts locked LP holdings; the backend computes all values at one ledger offset. */
export interface LpPosition {
  poolId: string;
  poolName: string;
  baseInstrument: InstrumentId;
  quoteInstrument: InstrumentId;
  lpInstrument: InstrumentId;
  availableLp: string;
  allocatedLp: string;
  totalLp: string;
  lpTokenSupply: string;
  share: string;
  baseValue: string;
  quoteValue: string;
}

export interface LpPositions {
  items: readonly LpPosition[];
  asOfOffset: number;
}
