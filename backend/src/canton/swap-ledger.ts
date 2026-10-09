import type { Account } from '../iam/accounts.js';
import { numericText, numericUnits, trimmedText } from '../platform/decimal.js';
import { CodedFailure, Conflict, LedgerUnavailable } from '../platform/errors.js';
import { canonicalInstant, epochMicros, epochNanos, instantText, NANOS_PER_SECOND } from '../platform/time.js';
import type { Confirmation, Swap, SwapStatus, Terms } from '../swaps/model.js';
import type { Signer } from '../tokens/model.js';
import {
  allocationReleases,
  allocationView,
  createdRequestAllocations,
  MIN_OUT_KEY,
  sameMetadata,
  withdrawn,
} from './allocations.js';
import { type PoolContract, type Token } from './contracts.js';
import { record, string } from './decode.js';
import { GRPC, LedgerRejected } from './http.js';
import { type InteractiveTransactions, type Prepared } from './interactive.js';
import {
  createdEvents,
  exercisedEvents,
  type Command,
  type CreatedEvent,
  type DisclosedContract,
  type ExercisedEvent,
  type Transaction,
} from './ledger.js';
import { isExactly, PoolAccess } from './packages.js';

/** How long a prepared transaction stays signable. */
const SIGNING_WINDOW = 45n * NANOS_PER_SECOND;
export const REQUEST_SWAP = 'PoolAccess_RequestSwap';
export const RECOVER_ALLOCATIONS = 'PoolAccess_RecoverAllocations';

/** The swap terms of a request and its allocations, with exact amounts. */
export interface SwapTermsValue {
  readonly requestId: string;
  readonly direction: string;
  readonly amountIn: bigint;
  readonly minOut: bigint;
  readonly settlementDeadline: string;
}

export interface SwapRequestValue {
  readonly poolCid: string;
  readonly trader: string;
  readonly terms: SwapTermsValue;
  readonly inputAllocation: string;
  readonly outputAllocation: string;
}

/** The tokens and DVV executor that the pool's allocations must name. */
export type SwapRoute = Pick<PoolContract, 'dvv' | 'baseToken' | 'quoteToken'>;

export interface SwapReceiptValue {
  readonly trader: string;
  readonly poolCid: string;
  readonly inputAllocation: string;
  readonly outputAllocation: string;
  readonly batchId: string;
  readonly terms: SwapTermsValue;
  readonly amountOut: bigint;
}

function units(value: unknown, what: string): bigint {
  return numericUnits(string(value, what));
}

function swapTerms(value: unknown, what = 'SwapTerms'): SwapTermsValue {
  const fields = record(value, what);
  return {
    requestId: string(fields.requestId, `${what}.requestId`),
    direction: string(fields.direction, `${what}.direction`),
    amountIn: units(fields.amountIn, `${what}.amountIn`),
    minOut: units(fields.minOut, `${what}.minOut`),
    settlementDeadline: string(fields.settlementDeadline, `${what}.settlementDeadline`),
  };
}

function sameTerms(left: SwapTermsValue, right: SwapTermsValue): boolean {
  return (
    left.requestId === right.requestId &&
    left.direction === right.direction &&
    left.amountIn === right.amountIn &&
    left.minOut === right.minOut &&
    epochNanos(left.settlementDeadline) === epochNanos(right.settlementDeadline)
  );
}

function swapRequestValue(value: unknown): SwapRequestValue {
  const fields = record(value, 'SwapRequest');
  return {
    poolCid: string(fields.poolCid, 'SwapRequest.poolCid'),
    trader: string(fields.trader, 'SwapRequest.trader'),
    terms: swapTerms(fields.terms),
    inputAllocation: string(fields.inputAllocation, 'SwapRequest.inputAllocation'),
    outputAllocation: string(fields.outputAllocation, 'SwapRequest.outputAllocation'),
  };
}

export function swapReceipt(value: unknown): SwapReceiptValue {
  const fields = record(value, 'SwapReceipt');
  return {
    trader: string(fields.trader, 'SwapReceipt.trader'),
    poolCid: string(fields.poolCid, 'SwapReceipt.poolCid'),
    inputAllocation: string(fields.inputAllocation, 'SwapReceipt.inputAllocation'),
    outputAllocation: string(fields.outputAllocation, 'SwapReceipt.outputAllocation'),
    batchId: string(fields.batchId, 'SwapReceipt.batchId'),
    terms: swapTerms(fields.terms),
    amountOut: units(fields.amountOut, 'SwapReceipt.amountOut'),
  };
}

/**
 * Builds the same ID as `Lib.Swap.settlementId`. Integer Numeric 10 units and epoch microseconds
 * keep the ID independent of decimal formatting.
 */
export function settlementId(terms: SwapTermsValue): string {
  return [
    'swap',
    terms.requestId,
    terms.direction,
    String(terms.amountIn),
    String(terms.minOut),
    String(epochMicros(terms.settlementDeadline)),
  ].join(':');
}

export function encodeTerms(terms: SwapTermsValue): Record<string, unknown> {
  return {
    requestId: terms.requestId,
    direction: terms.direction,
    amountIn: numericText(terms.amountIn),
    minOut: numericText(terms.minOut),
    settlementDeadline: terms.settlementDeadline,
  };
}

export function termsOf(terms: Terms, requestId: string): SwapTermsValue {
  return {
    requestId,
    direction: terms.direction,
    amountIn: numericUnits(terms.amountIn),
    minOut: numericUnits(terms.minOut),
    settlementDeadline: terms.settlementDeadline,
  };
}

/** Builds the signed request record that the settlement choice takes for a confirmed swap. */
export function swapRequestOf(swap: Swap): SwapRequestValue {
  const [inputAllocation, outputAllocation] = swap.allocationCids;
  if (swap.allocationCids.length !== 2 || inputAllocation === undefined || outputAllocation === undefined) {
    throw new Error('A swap requires two confirmed allocations');
  }
  return {
    poolCid: swap.poolId,
    trader: swap.trader,
    terms: termsOf(swap, swap.swapId),
    inputAllocation,
    outputAllocation,
  };
}

export function encodeSwapRequest(request: SwapRequestValue): Record<string, unknown> {
  return { ...request, terms: encodeTerms(request.terms) };
}

/** Checks an allocation's settlement, executor, funding, metadata and deadline against the signed request. */
export function validateAllocation(
  event: CreatedEvent,
  request: SwapRequestValue,
  route: SwapRoute,
  input: boolean,
): void {
  if (!matchesAllocation(event, request, route, input)) {
    throw new Error('Confirmed allocations differ from the signed request');
  }
}

type SignedSwap = Pick<SwapRequestValue, 'poolCid' | 'trader' | 'terms'>;

function matchesAllocation(event: CreatedEvent, request: SignedSwap, route: SwapRoute, input: boolean): boolean {
  const view = allocationView(event);
  const baseIn = request.terms.direction === 'BaseToQuote';
  const tokenOf: Token = input === baseIn ? route.baseToken : route.quoteToken;
  const spec = view.allocation;
  const funding = spec.nextIterationFunding;
  const fundingMatches =
    funding !== null &&
    (input ? funding.size === 1 && funding.get(tokenOf.instrument.id) === request.terms.amountIn : funding.size === 0);
  const metadata = input ? { [MIN_OUT_KEY]: trimmedText(request.terms.minOut) } : {};
  return !(
    view.executors.length !== 1 ||
    view.executors[0] !== route.dvv ||
    view.settlementId !== settlementId(request.terms) ||
    view.settlementCid !== request.poolCid ||
    view.numIterations !== 0n ||
    spec.admin !== tokenOf.instrument.admin ||
    spec.authorizer.owner !== request.trader ||
    spec.authorizer.provider !== null ||
    spec.authorizer.id !== '' ||
    !spec.committed ||
    !fundingMatches ||
    spec.transferLegSides.length > 0 ||
    !sameMetadata(spec.meta, metadata) ||
    spec.settlementDeadline === null ||
    epochNanos(spec.settlementDeadline) !== epochNanos(request.terms.settlementDeadline)
  );
}

/** Confirms both native allocations even when the former operator's access choice is private. */
export function allocationRequestConfirmation(
  tx: Transaction,
  request: SignedSwap,
  route: SwapRoute,
): Confirmation | undefined {
  const allocations = createdRequestAllocations(tx, request.poolCid, settlementId(request.terms), request.trader, [
    route.baseToken.instrument.admin,
    route.quoteToken.instrument.admin,
  ]);
  if (allocations.length !== 2) return undefined;
  const input = allocations.find((event) => matchesAllocation(event, request, route, true));
  const output = allocations.find((event) => matchesAllocation(event, request, route, false));
  if (!input || !output || input.contractId === output.contractId) {
    return undefined;
  }
  return result(tx, 'READY', [input.contractId, output.contractId], null);
}

/** A completed standard withdrawal of one of the swap's allocations by its trader. */
export function isWithdrawal(event: ExercisedEvent, swap: Swap): boolean {
  return (
    swap.allocationCids.includes(event.contractId) && event.actingParties.includes(swap.trader) && withdrawn(event)
  );
}

function result(tx: Transaction, status: SwapStatus, allocationCids: readonly string[], amountOut: string | null) {
  return {
    status,
    allocationCids,
    amountOut,
    updateId: tx.updateId,
    offset: tx.offset,
    confirmedAt: canonicalInstant(tx.effectiveAt),
  } satisfies Confirmation;
}

/** Complete release by withdrawals, cancellations or both, at or before `throughOffset`. */
export function withdrawalConfirmation(
  history: readonly Transaction[],
  swap: Pick<Swap, 'allocationCids' | 'trader'>,
  throughOffset: bigint,
  executors: readonly string[] = [],
): Confirmation | undefined {
  if (swap.allocationCids.length !== 2 || new Set(swap.allocationCids).size !== 2) return undefined;
  const release = allocationReleases(
    history.filter((tx) => tx.offset <= throughOffset),
    swap.allocationCids,
    swap.trader,
    executors,
  );
  if (release.remaining.length > 0 || !release.transaction) return undefined;
  return {
    ...result(release.transaction, release.cancellationReason ? 'CANCELLED' : 'WITHDRAWN', swap.allocationCids, null),
    ...(release.cancellationReason ? { cancellationReason: release.cancellationReason } : {}),
  };
}

function validateCreatedAllocation(tx: Transaction, request: SwapRequestValue, route: SwapRoute, input: boolean) {
  const id = input ? request.inputAllocation : request.outputAllocation;
  const events = createdEvents(tx).filter((event) => event.contractId === id);
  const [event] = events;
  if (events.length !== 1 || !event) throw new Error('Transaction did not create both requested allocations');
  validateAllocation(event, request, route, input);
}

/** The trader's request transaction: the signed terms and both allocations it created. */
export function requestConfirmation(
  tx: Transaction,
  expected: { readonly requestId: string; readonly terms: Terms },
  pool: PoolContract,
): Confirmation | undefined {
  const swap = expected.terms;
  for (const event of exercisedEvents(tx)) {
    if (
      !isExactly(event.templateId, PoolAccess) ||
      event.choice !== REQUEST_SWAP ||
      event.actingParties.length !== 1 ||
      event.actingParties[0] !== swap.trader
    ) {
      continue;
    }
    const argument = record(event.choiceArgument, REQUEST_SWAP);
    const request = swapRequestValue(event.exerciseResult);
    if (request.terms.requestId !== expected.requestId) continue;
    if (
      request.trader !== swap.trader ||
      request.poolCid !== swap.poolId ||
      !sameTerms(request.terms, swapTerms(argument.terms)) ||
      request.terms.direction !== swap.direction ||
      request.terms.amountIn !== numericUnits(swap.amountIn) ||
      request.terms.minOut !== numericUnits(swap.minOut) ||
      epochNanos(request.terms.settlementDeadline) !== epochNanos(swap.settlementDeadline) ||
      request.inputAllocation === request.outputAllocation
    ) {
      throw new Error('Confirmed swap differs from the signed request');
    }
    validateCreatedAllocation(tx, request, pool, true);
    validateCreatedAllocation(tx, request, pool, false);
    return result(tx, 'READY', [request.inputAllocation, request.outputAllocation], null);
  }
  return undefined;
}

/** Maps participant preparation failures to public API errors. */
function prepareFailure(error: unknown): unknown {
  if (error instanceof LedgerUnavailable) {
    return new CodedFailure(503, 'LEDGER_UNAVAILABLE', 'The participant could not prepare this transaction; try again');
  }
  if (!(error instanceof LedgerRejected)) return error;
  const refused = (grpcCode: number, status: number) =>
    error.grpcCode === grpcCode || (error.grpcCode === undefined && error.status === status);
  if (refused(GRPC.UNAUTHENTICATED, 401)) {
    return new CodedFailure(401, 'SESSION_EXPIRED', 'Sign in again before preparing the transaction');
  }
  if (refused(GRPC.PERMISSION_DENIED, 403)) {
    return new CodedFailure(403, 'LEDGER_ACCESS_DENIED', 'The current session cannot prepare this transaction');
  }
  return new Conflict(
    'The ledger state changed or rejected these terms; refresh and prepare again',
    'PREPARATION_REJECTED',
  );
}

/** Prepares a wallet transaction for the signing window and maps participant failures to API errors. */
export async function prepareForWallet(
  interactive: InteractiveTransactions,
  commandId: string,
  signer: Signer,
  accessToken: string,
  command: Command,
  disclosures: readonly DisclosedContract[],
  now: bigint,
): Promise<Prepared> {
  try {
    return await interactive.prepare(
      commandId,
      signer.userId,
      accessToken,
      signer.party,
      command,
      disclosures,
      instantText(now + SIGNING_WINDOW),
    );
  } catch (error) {
    throw prepareFailure(error);
  }
}

/** The trader's onboarded wallet party. */
export interface Signers {
  signer(account: Account): Promise<Signer>;
}
