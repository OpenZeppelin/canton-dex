import {
  depositAmounts,
  requireRatio,
  withdrawalAmounts,
  type DepositAmounts,
  type WithdrawalAmounts,
} from '../liquidity/math.js';
import {
  isDepositTerms,
  type Confirmation,
  type DepositTerms,
  type LiquidityStatus,
  type Request as PublicRequest,
  type RecoveryEffect,
  type Result,
  type Terms,
  type WithdrawalTerms,
} from '../liquidity/model.js';
import { NUMERIC_SCALE, numericText, numericUnits, trimmedText } from '../platform/decimal.js';
import { Conflict, InvalidRequest } from '../platform/errors.js';
import { canonicalInstant, epochMicros, epochNanos } from '../platform/time.js';
import type { PoolDetail } from '../pools/model.js';
import { tokenAmount } from '../swaps/math.js';
import { sameInstrument, type Instrument } from '../tokens/model.js';
import {
  allocationReleases,
  allocationView,
  createdRequestAllocations,
  MIN_BASE_OUT_KEY,
  MIN_LP_OUT_KEY,
  MIN_QUOTE_OUT_KEY,
  sameMetadata,
  withdrawn,
} from './allocations.js';
import {
  pool as decodePool,
  POOL_SETTLE,
  sameAccount,
  SETTLEMENT_BATCH_TAG,
  SETTLEMENT_RESULT_TAG,
  type PoolContract,
  type Token,
} from './contracts.js';
import { array, record, string } from './decode.js';
import {
  createdEvents,
  exercisedEvents,
  type CreatedEvent,
  type DisclosedContract,
  type ExercisedEvent,
  type Transaction,
} from './ledger.js';
import { isExactly, LiquidityReceipt, Pool, PoolAccess } from './packages.js';
import { basicAccount, type CantonPools, type PoolSnapshot } from './pools.js';

type Request = Pick<PublicRequest, 'requestId' | 'terms' | 'allocationCids'>;

export const UNIT = 10n ** BigInt(NUMERIC_SCALE);
export const REQUEST_DEPOSIT = 'PoolAccess_RequestLiquidityDeposit';
export const REQUEST_WITHDRAWAL = 'PoolAccess_RequestLiquidityWithdrawal';
const LP_BURN_LEG = 'lp-burn';
const SENDER_SIDE = 'SenderSide';
/** The CIP-0112 burn account, which has no owner or provider. */
const BURN_ACCOUNT = { owner: null, provider: null, id: 'cip-112/burn' };
const DEPOSITED = 'LiquidityDeposited';
const WITHDRAWN_LIQUIDITY = 'LiquidityWithdrawn';

/** A ledger liquidity request with raw terms that comparisons decode on demand. */
interface LedgerRequest {
  readonly poolCid: string;
  readonly trader: string;
  readonly terms: Readonly<Record<string, unknown>>;
  readonly allocations: readonly [string, string, string];
}

function units(value: unknown, what: string): bigint {
  return numericUnits(string(value, what));
}

function ledgerRequest(value: unknown, what: string): LedgerRequest {
  const fields = record(value, what);
  return {
    poolCid: string(fields.poolCid, `${what}.poolCid`),
    trader: string(fields.trader, `${what}.trader`),
    terms: record(fields.terms, `${what}.terms`),
    allocations: [
      string(fields.baseAllocation, `${what}.baseAllocation`),
      string(fields.quoteAllocation, `${what}.quoteAllocation`),
      string(fields.lpAllocation, `${what}.lpAllocation`),
    ],
  };
}

/**
 * Numeric 10 fields in settlement-ID order. Comparisons decode fields on demand; encoders use exact units.
 */
const DEPOSIT_AMOUNTS = ['maxBaseAmount', 'maxQuoteAmount', 'minLpOut', 'minRatio', 'maxRatio'] as const;
const WITHDRAWAL_AMOUNTS = ['lpAmount', 'minBaseOut', 'minQuoteOut'] as const;

function damlMode(terms: DepositTerms): string {
  return terms.mode === 'INITIAL' ? 'InitializeOnly' : 'Proportional';
}

function sameAmount(value: unknown, expected: string, what: string): boolean {
  return units(value, what) === numericUnits(expected);
}

function sameTime(value: unknown, expected: string, what: string): boolean {
  return epochNanos(string(value, what)) === epochNanos(expected);
}

/** Compares signed ledger terms with the request's approved terms. */
function matchesTerms(signed: Readonly<Record<string, unknown>>, expected: Request): boolean {
  const terms = expected.terms;
  const common =
    string(signed.requestId, 'terms.requestId') === expected.requestId &&
    sameTime(signed.settlementDeadline, terms.settlementDeadline, 'terms.settlementDeadline');
  if (!common) return false;
  if (isDepositTerms(terms)) {
    return (
      signed.mode === damlMode(terms) &&
      DEPOSIT_AMOUNTS.every((field) => sameAmount(signed[field], terms[field], `terms.${field}`))
    );
  }
  return (
    signed.mode === undefined &&
    WITHDRAWAL_AMOUNTS.every((field) => sameAmount(signed[field], terms[field], `terms.${field}`))
  );
}

/** Matches the request's pool, trader and approved terms. */
function matches(actual: LedgerRequest, expected: Request): boolean {
  return (
    actual.poolCid === expected.terms.poolId &&
    actual.trader === expected.terms.trader &&
    matchesTerms(actual.terms, expected)
  );
}

function sameAllocations(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((id, index) => id === expected[index]);
}

function requireAllocations(request: Request): readonly [string, string, string] {
  const [base, quote, lp] = request.allocationCids;
  if (
    request.allocationCids.length !== 3 ||
    new Set(request.allocationCids).size !== 3 ||
    base === undefined ||
    quote === undefined ||
    lp === undefined
  ) {
    throw new Error('Liquidity requires three confirmed allocations');
  }
  return [base, quote, lp];
}

function tokenAt(pool: PoolContract, index: number): Token {
  return index === 0 ? pool.baseToken : index === 1 ? pool.quoteToken : pool.lpToken;
}

export function instrumentOf(token: Token): Instrument {
  return { admin: token.instrument.admin, id: token.instrument.id };
}

/** Builds the same ID as `Lib.Liquidity.depositId` or `withdrawalId`, from Numeric 10 units and epoch microseconds. */
export function liquiditySettlementId(request: Request): string {
  const terms = request.terms;
  const atoms = (value: string) => String(numericUnits(value));
  const deadline = String(epochMicros(terms.settlementDeadline));
  if (isDepositTerms(terms)) {
    return [
      'deposit',
      request.requestId,
      damlMode(terms),
      ...DEPOSIT_AMOUNTS.map((field) => atoms(terms[field])),
      deadline,
    ].join(':');
  }
  return ['withdrawal', request.requestId, ...WITHDRAWAL_AMOUNTS.map((field) => atoms(terms[field])), deadline].join(
    ':',
  );
}

/**
 * Checks the allocation at `index` against the signed request's pool, settlement, trader account,
 * issuer, DVV executor and deadline, including funding, output minimums and LP burn terms.
 */
export function validateAllocation(event: CreatedEvent, request: Request, pool: PoolContract, index: number): void {
  if (!matchesAllocation(event, request, pool, index)) {
    throw new Error('Liquidity allocation differs from the signed request');
  }
}

function matchesAllocation(event: CreatedEvent, request: Request, pool: PoolContract, index: number): boolean {
  const view = allocationView(event);
  const spec = view.allocation;
  const token = tokenAt(pool, index);
  const terms = request.terms;
  const deposit = isDepositTerms(terms);
  const burn = !deposit && index === 2;
  const amountText = deposit
    ? [terms.maxBaseAmount, terms.maxQuoteAmount, terms.minLpOut][index]
    : [terms.minBaseOut, terms.minQuoteOut, terms.lpAmount][index];
  const minimumKey = deposit ? [null, null, MIN_LP_OUT_KEY][index] : [MIN_BASE_OUT_KEY, MIN_QUOTE_OUT_KEY, null][index];
  if (amountText === undefined || minimumKey === undefined)
    throw new Error('A liquidity request has three allocations');
  const amount = numericUnits(amountText);
  const metadata = minimumKey === null ? {} : { [minimumKey]: trimmedText(amount) };
  const funding = spec.nextIterationFunding;
  const fundingMatches = burn
    ? funding === null
    : funding !== null &&
      (deposit && index < 2 ? funding.size === 1 && funding.get(token.instrument.id) === amount : funding.size === 0);
  if (
    view.executors.length !== 1 ||
    view.executors[0] !== pool.dvv ||
    view.settlementId !== liquiditySettlementId(request) ||
    view.settlementCid !== terms.poolId ||
    view.numIterations !== 0n ||
    spec.admin !== token.instrument.admin ||
    !sameAccount(spec.authorizer, basicAccount(terms.trader)) ||
    !spec.committed ||
    spec.settlementDeadline === null ||
    epochNanos(spec.settlementDeadline) !== epochNanos(terms.settlementDeadline) ||
    !fundingMatches ||
    !sameMetadata(spec.meta, metadata) ||
    spec.transferLegSides.length !== (burn ? 1 : 0)
  ) {
    return false;
  }
  const [side] = spec.transferLegSides;
  if (!burn || !side) return true;
  return !(
    side.transferLegId !== LP_BURN_LEG ||
    side.side !== SENDER_SIDE ||
    !sameAccount(side.otherside, BURN_ACCOUNT) ||
    side.instrumentId !== token.instrument.id ||
    side.amount !== amount
  );
}

/** Confirms the three allocations even when the former operator's access choice is private. */
export function allocationRequestConfirmation(
  tx: Transaction,
  request: Request,
  pool: PoolContract,
): Confirmation | undefined {
  const allocations = createdRequestAllocations(
    tx,
    request.terms.poolId,
    liquiditySettlementId(request),
    request.terms.trader,
    [pool.baseToken.instrument.admin, pool.quoteToken.instrument.admin, pool.lpToken.instrument.admin],
  );
  if (allocations.length !== 3) return undefined;
  const ordered = [0, 1, 2].map((index) => allocations.find((event) => matchesAllocation(event, request, pool, index)));
  const ids = ordered.flatMap((event) => (event === undefined ? [] : [event.contractId]));
  if (ids.length !== 3 || new Set(ids).size !== 3) {
    return undefined;
  }
  return confirmed(tx, 'READY', ids, null);
}

function confirmed(
  tx: Transaction,
  status: LiquidityStatus,
  allocationCids: readonly string[],
  result: Result | null,
): Confirmation {
  return {
    status,
    allocationCids,
    result,
    updateId: tx.updateId,
    offset: tx.offset,
    confirmedAt: canonicalInstant(tx.effectiveAt),
  };
}

/** A completed standard withdrawal of one of the request's allocations by its trader. */
export function isRecovery(event: ExercisedEvent, request: Request): boolean {
  return (
    request.allocationCids.includes(event.contractId) &&
    event.actingParties.includes(request.terms.trader) &&
    withdrawn(event)
  );
}

/** Complete release of the three allocations by withdrawals, cancellations or both. */
export function recoveryConfirmation(
  history: readonly Transaction[],
  request: Request,
  dvv: string,
): Confirmation | undefined {
  if (request.allocationCids.length !== 3 || new Set(request.allocationCids).size !== 3) return undefined;
  const release = allocationReleases(history, request.allocationCids, request.terms.trader, [dvv]);
  if (release.remaining.length > 0 || !release.transaction) return undefined;
  return {
    ...confirmed(
      release.transaction,
      release.cancellationReason ? 'CANCELLED' : 'RECOVERED',
      request.allocationCids,
      null,
    ),
    ...(release.cancellationReason ? { cancellationReason: release.cancellationReason } : {}),
  };
}

/** Finds this request's receipt ID in the matching pool settlement batch. */
function settlementReceipt(event: ExercisedEvent, request: Request): string | undefined {
  const deposit = isDepositTerms(request.terms);
  if (event.choice !== POOL_SETTLE) return undefined;
  const kind = deposit ? 'deposit' : 'withdrawal';
  const batch = record(record(event.choiceArgument, POOL_SETTLE).batch, 'SettlementBatch');
  if (batch.tag !== SETTLEMENT_BATCH_TAG[kind]) return undefined;
  const result = record(event.exerciseResult, 'SettlementResult');
  if (result.tag !== SETTLEMENT_RESULT_TAG[kind]) return undefined;
  const requests = array(batch.value, 'requests', (item, what) =>
    ledgerRequest(record(item, what).request, `${what}.request`),
  );
  const receipts = array(record(result.value, 'batch result').receiptCids, 'receiptCids', string);
  if (receipts.length !== requests.length) {
    throw new Error(deposit ? 'Deposit batch receipt count differs' : 'Withdrawal batch receipt count differs');
  }
  const index = requests.findIndex(
    (settled) => matches(settled, request) && sameAllocations(settled.allocations, request.allocationCids),
  );
  return index < 0 ? undefined : receipts[index];
}

function depositOutcome(value: unknown) {
  const outcome = record(value, 'DepositOutcome');
  return {
    base: units(outcome.baseAmount, 'DepositOutcome.baseAmount'),
    quote: units(outcome.quoteAmount, 'DepositOutcome.quoteAmount'),
    baseRefund: units(outcome.baseRefund, 'DepositOutcome.baseRefund'),
    quoteRefund: units(outcome.quoteRefund, 'DepositOutcome.quoteRefund'),
    lp: units(outcome.lpAmount, 'DepositOutcome.lpAmount'),
  };
}

function withdrawalOutcome(value: unknown) {
  const outcome = record(value, 'WithdrawalOutcome');
  return {
    base: units(outcome.baseAmount, 'WithdrawalOutcome.baseAmount'),
    quote: units(outcome.quoteAmount, 'WithdrawalOutcome.quoteAmount'),
    lp: units(outcome.lpAmount, 'WithdrawalOutcome.lpAmount'),
  };
}

function receiptResult(value: unknown, request: Request): Result {
  const receipt = record(value, 'LiquidityReceipt');
  const terms = request.terms;
  if (
    string(receipt.requestId, 'LiquidityReceipt.requestId') !== request.requestId ||
    string(receipt.trader, 'LiquidityReceipt.trader') !== terms.trader ||
    string(receipt.poolCid, 'LiquidityReceipt.poolCid') !== terms.poolId
  ) {
    throw new Error('Liquidity receipt differs from the settled request');
  }
  const outcome = record(receipt.outcome, 'LiquidityReceipt.outcome');
  if (isDepositTerms(terms) && outcome.tag === DEPOSITED) {
    const { base, quote, baseRefund, quoteRefund, lp } = depositOutcome(outcome.value);
    if (
      lp < numericUnits(terms.minLpOut) ||
      base + baseRefund !== numericUnits(terms.maxBaseAmount) ||
      quote + quoteRefund !== numericUnits(terms.maxQuoteAmount)
    ) {
      throw new Error('Deposit receipt violates signed terms');
    }
    return {
      actualBaseIn: trimmedText(base),
      actualQuoteIn: trimmedText(quote),
      actualBaseRefund: trimmedText(baseRefund),
      actualQuoteRefund: trimmedText(quoteRefund),
      actualLpOut: trimmedText(lp),
    };
  }
  if (!isDepositTerms(terms) && outcome.tag === WITHDRAWN_LIQUIDITY) {
    const { base, quote, lp } = withdrawalOutcome(outcome.value);
    if (
      lp !== numericUnits(terms.lpAmount) ||
      base < numericUnits(terms.minBaseOut) ||
      quote < numericUnits(terms.minQuoteOut)
    ) {
      throw new Error('Withdrawal receipt violates signed terms');
    }
    return { actualLpBurned: trimmedText(lp), actualBaseOut: trimmedText(base), actualQuoteOut: trimmedText(quote) };
  }
  throw new Error('Liquidity receipt kind differs from request');
}

/** Reads settled amounts from the receipt returned by this transaction's pool batch choice. */
export function settlementResult(tx: Transaction, request: Request): Result | undefined {
  requireAllocations(request);
  for (const event of exercisedEvents(tx)) {
    if (!isExactly(event.templateId, Pool) || event.contractId !== request.terms.poolId) continue;
    const receiptId = settlementReceipt(event, request);
    if (receiptId === undefined) continue;
    const receipt = createdEvents(tx).find(
      (created) => created.contractId === receiptId && isExactly(created.templateId, LiquidityReceipt),
    );
    if (!receipt) throw new Error('Liquidity settlement receipt is missing');
    return receiptResult(receipt.createArgument, request);
  }
  return undefined;
}

export function encodeDepositTerms(requestId: string, terms: DepositTerms): Record<string, unknown> {
  return {
    requestId,
    mode: damlMode(terms),
    ...Object.fromEntries(DEPOSIT_AMOUNTS.map((field) => [field, numericText(numericUnits(terms[field]))])),
    settlementDeadline: terms.settlementDeadline,
  };
}

export function encodeWithdrawalTerms(requestId: string, terms: WithdrawalTerms): Record<string, unknown> {
  return {
    requestId,
    ...Object.fromEntries(WITHDRAWAL_AMOUNTS.map((field) => [field, numericText(numericUnits(terms[field]))])),
    settlementDeadline: terms.settlementDeadline,
  };
}

/** Encodes a confirmed request as a signed `DepositRequest` or `WithdrawalRequest` record. */
export function liquidityRequestOf(request: Request): Record<string, unknown> {
  const [baseAllocation, quoteAllocation, lpAllocation] = requireAllocations(request);
  const terms = request.terms;
  return {
    poolCid: terms.poolId,
    trader: terms.trader,
    terms: isDepositTerms(terms)
      ? encodeDepositTerms(request.requestId, terms)
      : encodeWithdrawalTerms(request.requestId, terms),
    baseAllocation,
    quoteAllocation,
    lpAllocation,
  };
}

export function requireInstruments(terms: Terms, pool: PoolContract): void {
  if (
    !sameInstrument(terms.baseInstrument, instrumentOf(pool.baseToken)) ||
    !sameInstrument(terms.quoteInstrument, instrumentOf(pool.quoteToken)) ||
    !sameInstrument(terms.lpInstrument, instrumentOf(pool.lpToken))
  ) {
    throw new InvalidRequest('Liquidity instruments differ from the pool');
  }
}

/** Calculates a deposit at the given reserves and checks its signed limits. */
export function validateDeposit(
  snapshot: PoolSnapshot,
  terms: DepositTerms,
  baseReserve: bigint,
  quoteReserve: bigint,
  supply: bigint,
): DepositAmounts {
  if ((supply === 0n) !== (terms.mode === 'INITIAL')) {
    throw new Conflict('Pool initialization changed; request a new quote', 'DEPOSIT_MODE_CHANGED');
  }
  requireInstruments(terms, snapshot.pool);
  const baseDecimals = Number(snapshot.pool.baseToken.decimals);
  const quoteDecimals = Number(snapshot.pool.quoteToken.decimals);
  const base = tokenAmount(terms.maxBaseAmount, baseDecimals, false);
  const quote = tokenAmount(terms.maxQuoteAmount, quoteDecimals, false);
  const minimum = tokenAmount(terms.minLpOut, NUMERIC_SCALE, true);
  const minRatio = tokenAmount(terms.minRatio, NUMERIC_SCALE, false);
  const maxRatio = tokenAmount(terms.maxRatio, NUMERIC_SCALE, false);
  if (minRatio > maxRatio) throw new InvalidRequest('Ratio bounds are reversed');
  const initialRatio = numericUnits(snapshot.config.initialRatio);
  requireRatio(supply === 0n ? UNIT : baseReserve, supply === 0n ? initialRatio : quoteReserve, minRatio, maxRatio);
  const result = depositAmounts(
    base,
    quote,
    initialRatio,
    baseReserve,
    quoteReserve,
    supply,
    baseDecimals,
    quoteDecimals,
  );
  if (result.lp < minimum) throw new Conflict('Current reserves cannot satisfy the minimum LP output', 'MIN_LP_OUT');
  return result;
}

/** Calculates a withdrawal at the given reserves and checks its signed minimum outputs. */
export function validateWithdrawal(
  snapshot: PoolSnapshot,
  terms: WithdrawalTerms,
  baseReserve: bigint,
  quoteReserve: bigint,
  supply: bigint,
): WithdrawalAmounts {
  requireInstruments(terms, snapshot.pool);
  const baseDecimals = Number(snapshot.pool.baseToken.decimals);
  const quoteDecimals = Number(snapshot.pool.quoteToken.decimals);
  const lp = tokenAmount(terms.lpAmount, NUMERIC_SCALE, false);
  const minBase = tokenAmount(terms.minBaseOut, baseDecimals, true);
  const minQuote = tokenAmount(terms.minQuoteOut, quoteDecimals, true);
  const result = withdrawalAmounts(lp, baseReserve, quoteReserve, supply, baseDecimals, quoteDecimals);
  if (result.base < minBase || result.quote < minQuote) {
    throw new Conflict('Current reserves cannot satisfy the signed withdrawal outputs', 'MIN_OUT');
  }
  return result;
}

export function reserves(snapshot: PoolSnapshot) {
  return {
    base: numericUnits(snapshot.state.baseReserve),
    quote: numericUnits(snapshot.state.quoteReserve),
    supply: numericUnits(snapshot.state.lpTokenSupply),
  };
}

/** The allocation and settlement arguments of the three tokens, with their disclosures. */
export interface LiquidityOperations {
  readonly args: Record<string, unknown>;
  readonly disclosures: DisclosedContract[];
}

/** The pools whose LP positions a trader can hold. */
export interface PoolList {
  pools(packageId: string): Promise<PoolDetail[]>;
}

export function recoveryEffect(
  allocationCid: string,
  request: Request,
  pool: PoolContract,
  index: number,
): RecoveryEffect {
  const terms = request.terms;
  const funds = isDepositTerms(terms) ? index < 2 : index === 2;
  const amount = !funds
    ? '0'
    : isDepositTerms(terms)
      ? index === 0
        ? terms.maxBaseAmount
        : terms.maxQuoteAmount
      : terms.lpAmount;
  return {
    allocationCid,
    instrument: instrumentOf(tokenAt(pool, index)),
    amount,
    kind: funds ? 'RETURN_FUNDS' : 'RELEASE_PERMISSION',
  };
}

export async function liquidityConfirmation(
  pools: CantonPools,
  tx: Transaction,
  expected: Request,
): Promise<Confirmation | undefined> {
  const deposit = isDepositTerms(expected.terms);
  for (const event of exercisedEvents(tx)) {
    if (event.actingParties.length !== 1 || event.actingParties[0] !== expected.terms.trader) continue;
    const choice = deposit ? REQUEST_DEPOSIT : REQUEST_WITHDRAWAL;
    if (!isExactly(event.templateId, PoolAccess) || event.choice !== choice) continue;
    const request = ledgerRequest(event.exerciseResult, deposit ? 'DepositRequest' : 'WithdrawalRequest');
    if (string(request.terms.requestId, 'terms.requestId') !== expected.requestId) continue;
    const signed = record(record(event.choiceArgument, choice).terms, `${choice}.terms`);
    // Check both the choice's submitted terms and its returned request against the approved terms.
    if (!matches(request, expected) || !matchesTerms(signed, expected)) {
      throw new Error(`Confirmed ${deposit ? 'deposit' : 'withdrawal'} differs from the signed request`);
    }
    const cids = request.allocations;
    if (new Set(cids).size !== 3) throw new Error('Liquidity requires three distinct allocations');
    const pool = decodePool((await pools.poolEvent(expected.terms.poolId, tx.offset)).createArgument);
    cids.forEach((cid, index) => {
      const allocation = createdEvents(tx).find((created) => created.contractId === cid);
      if (!allocation) throw new Error('Transaction lacks a requested allocation');
      validateAllocation(allocation, expected, pool, index);
    });
    return confirmed(tx, 'READY', cids, null);
  }
  return undefined;
}
