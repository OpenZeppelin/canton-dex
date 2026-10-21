import type { TransactionPreparation } from './common.js';
import type { InstrumentId } from './pool.js';

/** The instrument the trader supplies. */
export type SwapDirection = 'BaseToQuote' | 'QuoteToBase';

/**
 * The request's current submission, settlement or withdrawal status.
 *
 * - `PREPARED`: a transaction is prepared and awaits the trader's signature.
 * - `SUBMITTING`: the signature was accepted and submission is in progress.
 * - `UNRESOLVED`: the submission's outcome is unknown and is being reconciled.
 * - `READY`: the ledger confirmed both allocations and the request is queued.
 * - `BLOCKED`: a settlement attempt failed; the request remains queued.
 * - `SETTLING`: a batch reserved the request for preparation or submission.
 * - `SETTLED`: the batch committed; `amountOut` records the amount paid.
 * - `EXPIRED`: the settlement deadline elapsed; full allocation release is unconfirmed.
 * - `WITHDRAWING`, `WITHDRAWAL_UNRESOLVED`, `WITHDRAWN`: withdrawal is in progress,
 *   its outcome is unknown, or release of all allocations is confirmed.
 * - `FAILED`: submission definitely failed; `errorCode` gives the reason.
 * - `CANCELLING`: the venue is releasing allocations after rejection or a pool operator change.
 * - `CANCELLED`: release of all allocations is confirmed; `errorCode` gives the venue reason.
 */
export type SwapStatus =
  | 'PREPARED'
  | 'SUBMITTING'
  | 'UNRESOLVED'
  | 'READY'
  | 'BLOCKED'
  | 'SETTLING'
  | 'SETTLED'
  | 'EXPIRED'
  | 'WITHDRAWING'
  | 'WITHDRAWAL_UNRESOLVED'
  | 'WITHDRAWN'
  | 'FAILED'
  | 'CANCELLING'
  | 'CANCELLED';

/** Whether a preparation submits a swap or withdraws its allocations. */
export type SwapAction = 'SUBMIT' | 'WITHDRAW';

/**
 * The pool, direction and amount to quote. Amounts are decimal strings.
 *
 * `slippageBps` ranges from 0 to 5000 basis points and determines the quoted
 * minimum output.
 */
export interface SwapQuoteInput {
  poolId: string;
  direction: SwapDirection;
  amountIn: string;
  slippageBps: number;
}

/**
 * An estimate based on one observed pool state.
 *
 * `expectedOut` is the output at that state. A batch reprices requests in order
 * against its evolving reserves, so actual output may differ. `minOut` is a
 * proposed minimum rounded up to the output token's precision, so rounding does
 * not widen the selected slippage tolerance. Settlement enforces the minimum
 * approved during preparation.
 * `quoteExpiresAt` limits when a new preparation can be created; an existing
 * preparation has its own signing expiry. `stateId` identifies the quoted state.
 */
export interface SwapQuote extends SwapTerms {
  quoteId: string;
  slippageBps: number;
  stateId: string;
  quoteExpiresAt: string;
}

/**
 * The limits the trader approves. `minOut` cannot exceed the quoted output, and
 * `settlementDeadline` cannot exceed the quote's supported window. Callers can
 * use the quote's values or choose a lower minimum and an earlier deadline.
 * At least thirty seconds must remain when the server prepares the transaction;
 * an earlier deadline must allow for network and preparation delays.
 * Choosing zero explicitly removes the trader's minimum-output protection.
 */
export interface PrepareSwapInput {
  quoteId: string;
  minOut: string;
  settlementDeadline: string;
}

/** A preparation identifier and the wallet's signature over its transaction hash. */
export interface SubmitSignatureInput {
  preparationId: string;
  /** Base64-encoded ASN.1 DER secp256k1 ECDSA or raw Ed25519 signature. */
  signature: string;
}

/** Approved request terms and informational quote estimates returned with the preparation. */
export interface SwapTerms {
  poolId: string;
  poolName: string;
  trader: string;
  direction: SwapDirection;
  inputInstrument: InstrumentId;
  outputInstrument: InstrumentId;
  amountIn: string;
  /** Estimated output at the quoted state; settlement computes the actual output. */
  expectedOut: string;
  /**
   * Exact input × fee basis points / 10,000 estimate, with no separate fee transfer.
   * It can have more fractional digits than the input token's transferable precision.
   */
  feeAmount: string;
  minOut: string;
  settlementDeadline: string;
}

/**
 * Signing details for a prepared swap submission or withdrawal.
 *
 * Transaction bytes stay in the backend. The caller passes the participant's
 * hash to the wallet unchanged. `hashingSchemeVersion` identifies the transaction
 * hashing scheme, and `publicKeyFingerprint` identifies the registered signing key.
 */
export interface SwapPreparation extends TransactionPreparation {
  swapId: string;
  action: SwapAction;
  terms: SwapTerms;
}

/**
 * Approved terms, quoted estimates and the request's current progress.
 *
 * `arrivalSequence` orders the pool's swap queue. It is assigned when the signature
 * is admitted and changes when a deferred request is returned to the queue's tail.
 * `amountOut` is null until settlement is confirmed, then records the amount paid,
 * which can exceed `minOut`.
 */
export interface Swap extends SwapTerms {
  swapId: string;
  quoteId: string;
  status: SwapStatus;
  arrivalSequence: number | null;
  createdAt: string;
  submittedAt: string | null;
  updatedAt: string;
  settlementId: string | null;
  amountOut: string | null;
  allocationCids: readonly string[];
  updateId: string | null;
  errorCode: string | null;
  error: string | null;
  /** Whether status, confirmed allocations and the elapsed deadline permit withdrawal. */
  canWithdraw: boolean;
}

/** One page of the caller's requests, newest first. */
export interface SwapActivity {
  items: readonly Swap[];
  /** Null on the last page; otherwise pass it as `cursor` to request the next page. */
  nextCursor: string | null;
}

/** Filters the caller's history. Omitted fields are not sent. */
export interface SwapActivityQuery {
  status?: SwapStatus;
  /** Between 1 and 100. The server's default applies when omitted. */
  limit?: number;
  cursor?: string;
}
