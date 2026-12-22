import {
  DexClientError,
  type Balance,
  type CancelReason,
  type LiquidityRequestState,
  type LiquidityRequestSummary,
  type PoolProposalTerms,
  type PoolReserves,
  type PoolSummary,
  type Position,
  type SwapRecovery,
  type SwapRequest,
  type SwapSettlement,
} from '@canton-dex/client';
import {
  calculateLiquidityRatio,
  DAML_DECIMAL_PLACES,
  decimalToUnits,
  isPositiveDecimal,
  isQuantized,
  isSameAmount,
  MAX_SETTLEMENT_DEFERRALS,
  unitsToDecimal,
} from '@canton-dex/shared';

export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';
export const positionLoadErrorMessage = 'Could not load your position';
export const swapSnapshotLoadErrorMessage = 'Could not load the pool data';
export const swapReservesConflictMessage =
  'The venue reported different reserves for the same pool state, so the swap cannot be reviewed.';
export const poolPausedLabel = 'Paused by the operator: new requests open once it resumes';
export const operatorPoolPausedLabel = 'Paused: requests queue, nothing settles';
export const poolRunningLabel = 'Running';
export const poolPausedBadgeLabel = 'Paused';
export const poolStatusUnavailableLabel = 'Status unavailable';
export const deadlineRangeUnavailableMessage = 'The deadline range appears once you can swap in this pool.';
export const poolPausedMessage = 'The operator paused this pool, so it settles nothing until the pool resumes.';
/** The tolerances a trader picks from, in basis points. */
export const TOLERANCE_PRESETS_BPS = [10, 50, 100] as const;
/** The tolerance a ticket starts with, in basis points. */
export const DEFAULT_TOLERANCE_BPS = 50;

/** A disconnected trader can review a quote. Once connected, wait for that wallet's holdings. */
export type PoolBalances = 'disconnected' | 'unavailable' | readonly Balance[];

export function getBalance(balances: PoolBalances, admin: string, symbol: string) {
  if (typeof balances === 'string') return balances;
  return (
    balances.find((b) => b.admin === admin && b.instrumentId === symbol) ?? { available: '0', largestUnlocked: '0' }
  );
}

export function getBalanceError(balance: ReturnType<typeof getBalance>, amount: string, symbol: string) {
  if (typeof balance === 'string') return;
  const units = decimalToUnits(amount);
  if (units > decimalToUnits(balance.available))
    return `Insufficient ${symbol} balance. Available: ${balance.available}.`;
  if (units > decimalToUnits(balance.largestUnlocked))
    return `Use at most ${balance.largestUnlocked} ${symbol} from one unlocked holding.`;
}

/**
 * The most LP that Max offers for one withdrawal: the available LP, or less when no single unlocked LP holding covers
 * it. Without a known LP balance it is the available LP.
 */
export function getWithdrawalMaximum(balance: ReturnType<typeof getBalance>, lpAvailable: string | undefined) {
  if (typeof balance === 'string' || !lpAvailable) return lpAvailable;
  return decimalToUnits(balance.largestUnlocked) < decimalToUnits(lpAvailable) ? balance.largestUnlocked : lpAvailable;
}

/** The trader's status for a pool: their access, then the operator's pause, both unknown after a failed read. */
export type PoolAccessStatus = 'unavailable' | 'required' | 'paused' | 'approved';

export function getPoolAccessStatus({ hasPoolAccess, paused }: PoolSummary, unavailable: boolean): PoolAccessStatus {
  if (unavailable) return 'unavailable';
  if (!hasPoolAccess) return 'required';
  return paused ? 'paused' : 'approved';
}

/** The trader's status line for each status of a pool. */
export const poolAccessLabels: Record<PoolAccessStatus, string> = {
  unavailable: 'Access unavailable',
  required: 'Access required',
  paused: poolPausedLabel,
  approved: 'Access approved',
};

/** What a summary shows for a figure that the venue did not report or that a failed read made stale. */
export const unavailableLabel = 'Unavailable';

export function formatPoolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError
    ? 'Spot price unavailable'
    : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}

/**
 * The trader's position in one pool as the last read of the positions shows it. Only a read that succeeded last is
 * current; after a failed read the position is unknown. A current `position` is undefined when the trader holds no LP.
 * The position is `unavailable` when the venue cannot report it and no failure occurred: the pool state is unknown, or
 * the trader has no access yet and no verified, approved party.
 */
export type PositionRead =
  | { outcome: 'loading' }
  | { outcome: 'failed'; error: Error }
  | { outcome: 'unavailable' }
  | { outcome: 'current'; position: Position | undefined };

/** What the positions read says about this pool. Data that a later failed read made stale is dropped. */
export function getPositionRead(
  { data, error }: { data: Position[] | undefined; error: Error | undefined },
  { poolId, hasPoolAccess, reserves }: PoolSummary,
  poolsUnavailable: boolean,
): PositionRead {
  if (error && !hasPoolAccess && isOnboardingPending(error)) return { outcome: 'unavailable' };
  if (error) return { outcome: 'failed', error };
  if (!data) return { outcome: 'loading' };
  const position = data.find((candidate) => candidate.poolId === poolId);
  // The venue omits a pool whose reserves it cannot read, so a missing position there is unknown, not empty.
  if (!position && (poolsUnavailable || reserves === null)) return { outcome: 'unavailable' };
  return { outcome: 'current', position };
}

const SHARE_PERCENT_DECIMALS = 4;

/**
 * A holder's share of the pool as a percentage with up to four decimal places, such as `25%`. A share with more
 * decimal places is rounded down and marked as approximate, such as `≈ 4.1533%`. A holder's share is never shown as
 * zero: below the shown precision, including a share the backend rounded down to `0`, it reads `<0.0001%`.
 */
export function formatPoolShare(share: string) {
  const step = 10n ** BigInt(DAML_DECIMAL_PLACES - SHARE_PERCENT_DECIMALS);
  const exactUnits = decimalToUnits(share) * 100n;
  const percentUnits = exactUnits / step;
  if (percentUnits === 0n) return `<${unitsToDecimal(1n, SHARE_PERCENT_DECIMALS)}%`;
  const percent = `${unitsToDecimal(percentUnits, SHARE_PERCENT_DECIMALS)}%`;
  return exactUnits % step === 0n ? percent : `≈ ${percent}`;
}

/** A basis point is a hundredth of a percent. */
const PERCENT_DECIMALS_IN_BASIS_POINTS = 2;

/**
 * Basis points as a percentage, such as `0.5%` for a tolerance or `0.3%` for a swap fee. With `padFraction`, the
 * percentage always has two decimal places, such as `0.30%`.
 */
export function formatBasisPoints(bps: number, { padFraction = false }: { padFraction?: boolean } = {}) {
  const percent = unitsToDecimal(BigInt(bps), PERCENT_DECIMALS_IN_BASIS_POINTS);
  if (!padFraction) return `${percent}%`;
  const [whole = '0', fraction = ''] = percent.split('.');
  return `${whole}.${fraction.padEnd(PERCENT_DECIMALS_IN_BASIS_POINTS, '0')}%`;
}

/** A swap fee as its amount and its rate, such as `0.03 dCBTC (30 bps)`. */
export const formatFee = (feeAmount: string, symbol: string, feeBps: number) =>
  `${feeAmount} ${symbol} (${String(feeBps)} bps)`;

export const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

/** The time left before a deadline in its largest units, such as `23 h 59 min`, `5 min` or `45 s`. */
export function formatTimeLeft(timeLeftMs: number) {
  if (timeLeftMs >= HOUR_MS)
    return `${String(Math.floor(timeLeftMs / HOUR_MS))} h ${String(Math.floor((timeLeftMs % HOUR_MS) / MINUTE_MS))} min`;
  if (timeLeftMs >= MINUTE_MS) return `${String(Math.floor(timeLeftMs / MINUTE_MS))} min`;
  return `${String(Math.max(0, Math.ceil(timeLeftMs / SECOND_MS)))} s`;
}

/** A reserve without trailing zeros, such as `100` for `100.0000000000`. */
export const formatReserve = (reserve: string) => unitsToDecimal(decimalToUnits(reserve));

/** Shortens long text to its first and last characters around an ellipsis. */
export function truncateMiddle(value: string, { headLength, tailLength }: { headLength: number; tailLength: number }) {
  return value.length <= headLength + tailLength + 1
    ? value
    : `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}

/** A request or pool ID shortened for a table cell. */
export const formatShortId = (id: string) => truncateMiddle(id, { headLength: 10, tailLength: 6 });

/** The request tables show this many characters at each end of a shortened ID. */
const COMPACT_ID_END_LENGTH = 4;

/** A request reference shortened to its first and last four characters, as the request tables show it. */
export const formatRequestReference = (reference: string) =>
  truncateMiddle(reference, { headLength: COMPACT_ID_END_LENGTH, tailLength: COMPACT_ID_END_LENGTH });

/** A pool's token pair, base first, such as `dCBTC/cUSDC`. */
/** The symbols that name a pool's tokens. */
export type PoolSymbols = Pick<PoolSummary, 'baseSymbol' | 'quoteSymbol'>;

export const formatPoolPair = ({ baseSymbol, quoteSymbol }: PoolSymbols) => `${baseSymbol}/${quoteSymbol}`;

/** The pool's base and quote symbols, or `base` and `quote` while the pool is unknown. */
export const getPoolSymbols = (pool: PoolSymbols | undefined) => ({
  base: pool?.baseSymbol ?? 'base',
  quote: pool?.quoteSymbol ?? 'quote',
});

export type SwapLeg = SwapRecovery['leg'];

/**
 * The two allocations of a swap request as the ledger evidences them. The input locks the tokens the trader pays and
 * returns them on withdrawal. The output authorizes receipt of the other token and is released on withdrawal. A
 * settlement consumes both allocations, and a return by the venue withdraws both. `payout` is the amount that Canton
 * recorded for the settlement, in the output token, and is undefined until the swap settles.
 */
export function getSwapLegs(
  { terms, inputAllocation, outputAllocation, inputReturned, outputReleased, settlement }: SwapRequest,
  pool: PoolSummary | undefined,
) {
  const { base, quote } = getPoolSymbols(pool);
  const [symbolIn, symbolOut] = terms.direction === 'BaseToQuote' ? [base, quote] : [quote, base];
  const amountIn = `${terms.amountIn} ${symbolIn}`;
  const settled = settlement?.outcome === 'settled';
  const inputDone = settlement?.outcome === 'returned' || inputReturned;
  const outputDone = settlement?.outcome === 'returned' || outputReleased;
  return {
    symbolIn,
    symbolOut,
    amountIn,
    minOut: `${terms.minOut} ${symbolOut}`,
    payout: settled
      ? { amountOut: `${settlement.amountOut} ${symbolOut}`, receiptCid: settlement.receiptCid }
      : undefined,
    legs: [
      {
        leg: 'input',
        name: `Input of ${amountIn}`,
        allocation: inputAllocation,
        done: settled || inputDone,
        state: settled ? 'Paid' : inputDone ? 'Returned' : 'Locked',
        recover: `Withdraw ${amountIn}`,
      },
      {
        leg: 'output',
        name: `Receipt of ${symbolOut}`,
        allocation: outputAllocation,
        done: settled || outputDone,
        state: settled ? 'Received' : outputDone ? 'Released' : 'Open',
        recover: 'Release receipt permission',
      },
    ] satisfies [SwapLegState, SwapLegState],
  };
}

/** The input of a swap request above the minimum it accepts, such as `0.1 dCBTC` and `Min. 9,900 cUSDC`. */
export function formatSwapTermLines(swap: SwapRequest, pool: PoolSummary | undefined): readonly [string, string] {
  const { symbolIn, symbolOut } = getSwapLegs(swap, pool);
  return [
    `${formatGroupedAmount(swap.terms.amountIn)} ${symbolIn}`,
    `Min. ${formatGroupedAmount(swap.terms.minOut)} ${symbolOut}`,
  ];
}

/** One allocation of a swap request: which leg, its contract, whether it is final and its state, such as `Locked`. */
interface SwapLegState {
  leg: SwapLeg;
  name: string;
  allocation: string;
  done: boolean;
  state: string;
  recover: string;
}

/**
 * Where a swap request is in settlement. A request without a settlement waits in the queue of its pool, unless a
 * withdrawal of one of its allocations removed it from the queue. A withdrawal also replaces a deferred or skipped
 * result, because the venue cannot settle the request after it.
 */
export type SwapSettlementState = SwapSettlement['outcome'] | 'queued' | 'withdrawn';

const swapSettlementLabels: Record<SwapSettlementState, string> = {
  queued: 'Queued',
  settling: 'Settlement in progress',
  deferred: 'Deferred',
  skipped: 'Not settled',
  returning: 'Return in progress',
  returned: 'Funds returned',
  settled: 'Settled',
  withdrawn: 'Withdrawn',
};

/** The settlement state of a swap request, its label and the reason that the venue gave when it did not settle. */
export function getSwapSettlement({ settlement, inputReturned, outputReleased }: SwapRequest) {
  const withdrawn = inputReturned || outputReleased;
  const unsettled = settlement?.outcome === 'deferred' || settlement?.outcome === 'skipped';
  const state: SwapSettlementState =
    withdrawn && (!settlement || unsettled) ? 'withdrawn' : (settlement?.outcome ?? 'queued');
  return {
    state,
    label: swapSettlementLabels[state],
    reason: unsettled && !withdrawn ? settlement.reason : undefined,
  };
}

/**
 * The venue checks the Snap signature before it sends the transaction to Canton. Any other failure of a signed
 * submission, a timeout included, can come after Canton got the transaction.
 */
export const isRejectedSignature = (cause: unknown) =>
  cause instanceof DexClientError && cause.hasCode('INVALID_PREPARATION_SIGNATURE');

/**
 * Whether the venue refused a read because the trader has no verified party or no approved application yet. A trader
 * who browses the pools before the onboarding ends gets this answer, and it does not show a fault.
 */
export const isOnboardingPending = (cause: unknown) =>
  cause instanceof DexClientError &&
  cause.status === 409 &&
  (cause.hasCode('PARTY_REQUIRED') || cause.problem?.code === undefined);

/** Whether the venue refused the trader's session or access, so asking again cannot succeed. */
export const isAccessRefused = (cause: unknown) =>
  cause instanceof DexClientError && (cause.kind === 'authentication' || cause.status === 401 || cause.status === 403);

/** Throws unless the Snap key at `keyIndex` is the key that the trader's party registered. */
export function verifySnapFingerprint(fingerprint: string, registeredFingerprint: string, keyIndex: number) {
  if (fingerprint !== registeredFingerprint)
    throw new Error(`The Snap key at index ${String(keyIndex)} does not match your registered party.`);
}

/** Moves focus to the element unless a hidden panel holds it, such as an operation tab that the trader left. */
export function focusShownElement(element: HTMLElement | null) {
  if (element && !element.closest('[hidden]')) element.focus();
}

/** How an operator table shows one request: its row key, its reference and its trader. */
export interface RequestIdentity {
  key: string;
  reference: string;
  trader: string;
}

/** Show the same Canton party as the swap list, regardless of the request ID. */
export const getLiquidityRequestIdentity = ({ requestId, partyId }: LiquidityRequestSummary): RequestIdentity => ({
  key: requestId,
  reference: requestId,
  trader: partyId,
});

/** A base and a quote amount in the pool's symbols, such as `0.25 dCBTC + 100.5 cUSDC`. */
export function formatTokenAmounts(
  { baseAmount, quoteAmount }: { baseAmount: string; quoteAmount: string },
  pool: PoolSymbols | undefined,
) {
  const { base, quote } = getPoolSymbols(pool);
  return `${baseAmount} ${base} + ${quoteAmount} ${quote}`;
}

/** Why a request did not settle, as its trader and the operator read it. */
export const cancelReasonMessages: Record<CancelReason, string> = {
  Deadline: 'The settlement deadline passed before the pool settled the request.',
  Limit: 'The pool price moved beyond the signed limits.',
  Access: 'The pool access grant ended before settlement.',
  Terms: 'The request did not match its signed terms.',
};

/** Why the settlement dry run deferred a request and when it tries again, as its trader and the operator read it. */
export const formatDeferredRequestMessage = (retryAt: string) =>
  `The pool cannot settle it within the signed limits at its current state yet. The DEX tries again on ${new Date(retryAt).toLocaleString()}.`;

const fundsLabels = { returning: 'funds returning', returned: 'funds returned', locked: 'funds locked' } as const;

/** Where a listed request's settlement stands, such as `Not settled (BelowMinLpOut), funds returned`. */
export function formatRequestResult(state: LiquidityRequestState) {
  if (state.status === 'pending') return 'Not started';
  const { result } = state;
  if (result.outcome === 'queued') return 'Queued';
  if (result.outcome === 'deferred')
    return `Deferred (${result.cause}), ${String(result.deferrals)} of ${String(MAX_SETTLEMENT_DEFERRALS)}`;
  if (result.outcome === 'settled') return 'Settled';
  return `Not settled (${result.cause}), ${fundsLabels[result.funds]}`;
}

/** A suggested seed is this fraction of the token's largest reserve at the venue: a tenth. */
const SUGGESTED_SEED_RESERVE_DIVISOR = 10n;

/** A token by its instrument: two registries can issue tokens with the same ID. */
export interface TokenInstrument {
  admin: string;
  id: string;
}

const isSameInstrument = (left: TokenInstrument, right: TokenInstrument) =>
  left.admin === right.admin && left.id === right.id;

/** The token's reserves in the pools whose current state the venue read, each with the pool's other token. */
function getTokenReserves(pools: readonly PoolSummary[], token: TokenInstrument) {
  return pools.flatMap(({ baseSymbol, baseAdmin, quoteSymbol, quoteAdmin, reserves }) => {
    if (!reserves) return [];
    const base = { admin: baseAdmin, id: baseSymbol };
    const quote = { admin: quoteAdmin, id: quoteSymbol };
    if (isSameInstrument(base, token))
      return [{ reserve: reserves.baseReserve, other: quote, otherReserve: reserves.quoteReserve }];
    if (isSameInstrument(quote, token))
      return [{ reserve: reserves.quoteReserve, other: base, otherReserve: reserves.baseReserve }];
    return [];
  });
}

/** A tenth of the token's largest reserve in the venue's pools, rounded down to its decimals, if any pool holds it. */
export function findSuggestedSeedAmount(pools: readonly PoolSummary[], token: TokenInstrument, decimals: number) {
  const largest = getTokenReserves(pools, token)
    .map(({ reserve }) => decimalToUnits(reserve))
    .reduce((max, units) => (units > max ? units : max), 0n);
  const step = 10n ** BigInt(DAML_DECIMAL_PLACES - decimals);
  const suggested = (largest / SUGGESTED_SEED_RESERVE_DIVISOR / step) * step;
  return suggested > 0n ? unitsToDecimal(suggested) : undefined;
}

/** How many quote tokens one base token is worth in the venue's pools, through a token both trade against. */
export interface ImpliedPrice {
  through: TokenInstrument;
  /** Reserve units: the price is `numerator / denominator`. */
  numerator: bigint;
  denominator: bigint;
}

export function findImpliedPrice(
  pools: readonly PoolSummary[],
  base: TokenInstrument,
  quote: TokenInstrument,
): ImpliedPrice | undefined {
  for (const baseSide of getTokenReserves(pools, base)) {
    const quoteSide = getTokenReserves(pools, quote).find(({ other }) => isSameInstrument(other, baseSide.other));
    if (!quoteSide || isSameInstrument(baseSide.other, quote)) continue;
    // (through per base) / (through per quote)
    return {
      through: baseSide.other,
      numerator: decimalToUnits(baseSide.otherReserve) * decimalToUnits(quoteSide.reserve),
      denominator: decimalToUnits(baseSide.reserve) * decimalToUnits(quoteSide.otherReserve),
    };
  }
}

/** The quote amount that opens the pool at the price, rounded down to the quote token's decimals. */
export function toImpliedQuoteAmount(baseAmount: string, { numerator, denominator }: ImpliedPrice, decimals: number) {
  if (denominator === 0n) return undefined;
  const step = 10n ** BigInt(DAML_DECIMAL_PLACES - decimals);
  const units = ((decimalToUnits(baseAmount) * numerator) / denominator / step) * step;
  return units > 0n ? unitsToDecimal(units) : undefined;
}

/** A summary shows an amount of one or more with two decimal places. */
const SUMMARY_FRACTION_DIGITS = 2;
/** A summary shows an amount below one with its first four significant digits. */
const SUMMARY_SIGNIFICANT_DIGITS = 4;

const groupThousands = (whole: bigint) => String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Nonnegative decimal text with any number of decimal places, such as a spot price, as units and decimal places. */
function parseDecimalText(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.');
  return { units: BigInt(whole + fraction), decimals: fraction.length };
}

/** An amount in full, with its whole part in groups of three digits, such as `1,250,000.125`. */
export function formatGroupedAmount(amount: string) {
  const [whole = '0', fraction = ''] = amount.split('.');
  const shownFraction = fraction.replace(/0+$/, '');
  return `${groupThousands(BigInt(whole))}${shownFraction ? `.${shownFraction}` : ''}`;
}

/**
 * The opening price of a pool proposal: quote tokens per base token at its seed, rounded down to the Daml decimal
 * places, or `<0.0000000001` when it rounds down to zero. `grouped` groups the whole part in threes, as a table shows it.
 */
export function formatOpeningPrice(
  { base, quote }: Pick<PoolProposalTerms, 'base' | 'quote'>,
  { grouped = false }: { grouped?: boolean } = {},
) {
  const price = calculateLiquidityRatio(DAML_DECIMAL_PLACES, 'down', '1', quote.amount, base.amount);
  if (isSameAmount(price, '0')) return `<${unitsToDecimal(1n)}`;
  return grouped ? formatGroupedAmount(price) : price;
}

/** A pool reserve with every decimal place the venue reports and its token, or `Unavailable` while it is unknown. */
export function formatPoolReserve(reserve: string | undefined, symbol: string) {
  return reserve === undefined ? unavailableLabel : `${formatGroupedAmount(reserve)} ${symbol}`;
}

/**
 * An amount for a summary, with its whole part in groups of three digits. A whole amount has no decimal places, such as
 * `1,250,000`, or two with `padWhole`, such as `4,000.00`. Another amount of one or more has two, such as `12.50`. An
 * amount below one keeps its first four significant digits, such as `0.001235`, so a positive amount never reads as
 * zero.
 */
export function formatSummaryAmount(amount: string, { padWhole = false }: { padWhole?: boolean } = {}) {
  const { units, decimals } = parseDecimalText(amount);
  const unit = 10n ** BigInt(decimals);
  if (units % unit === 0n) {
    const whole = groupThousands(units / unit);
    return padWhole ? `${whole}.${'0'.repeat(SUMMARY_FRACTION_DIGITS)}` : whole;
  }
  const places =
    units >= unit
      ? SUMMARY_FRACTION_DIGITS
      : Math.min(decimals, decimals - String(units).length + SUMMARY_SIGNIFICANT_DIGITS);
  const rounded =
    places >= decimals
      ? units * 10n ** BigInt(places - decimals)
      : (units + 10n ** BigInt(decimals - places) / 2n) / 10n ** BigInt(decimals - places);
  const scale = 10n ** BigInt(places);
  const digits = String(rounded % scale)
    .padStart(places, '0')
    .padEnd(SUMMARY_FRACTION_DIGITS, '0');
  const fraction = digits.slice(0, SUMMARY_FRACTION_DIGITS) + digits.slice(SUMMARY_FRACTION_DIGITS).replace(/0+$/, '');
  return `${groupThousands(rounded / scale)}.${fraction}`;
}

/**
 * What a base and a quote amount are worth together in the quote token at the spot price, as exact decimal text: the
 * quote amount plus the base amount times the price. A spot price can have more decimal places than a Daml `Decimal`.
 */
export function toQuoteValue({ baseAmount, quoteAmount }: Position['redemption'], spotPrice: string) {
  const price = parseDecimalText(spotPrice);
  const units = decimalToUnits(quoteAmount) * 10n ** BigInt(price.decimals) + decimalToUnits(baseAmount) * price.units;
  return unitsToDecimal(units, DAML_DECIMAL_PLACES + price.decimals);
}

/** The most decimal places a quotient takes to show its first significant digits. */
const MAX_QUOTIENT_DECIMALS = 60;

/**
 * `numerator / denominator` as decimal text, rounded down, with ten decimal places or more: enough for its first four
 * significant digits, so a small positive quotient keeps its digits. Both operands are units of the same scale.
 */
function toSignificantQuotient(numerator: bigint, denominator: bigint) {
  let decimals = DAML_DECIMAL_PLACES;
  const shift = () => (numerator * 10n ** BigInt(decimals)) / denominator;
  let quotient = shift();
  while (quotient < 10n ** BigInt(SUMMARY_SIGNIFICANT_DIGITS - 1) && decimals < MAX_QUOTIENT_DECIMALS) {
    decimals += 1;
    quotient = shift();
  }
  return unitsToDecimal(quotient, decimals);
}

/** What a pool holds, valued in its quote token at its own spot price, and what one LP token is worth. */
export interface PoolValue {
  /** What each reserve is worth: the base reserve at the spot price is worth the quote reserve. */
  reserveValue: string;
  /** Both reserves together: twice the quote reserve. */
  totalValue: string;
  /** The total value over the whole LP supply, the locked supply included, or undefined without LP supply. */
  lpTokenValue: string | undefined;
}

/** The value of the pool's reserves, or undefined while the pool state is unavailable or a reserve is not positive. */
export function findPoolValue(reserves: PoolReserves | null): PoolValue | undefined {
  if (!reserves || !isPositiveDecimal(reserves.baseReserve) || !isPositiveDecimal(reserves.quoteReserve)) return;
  // The spot price is quoteReserve / baseReserve, so the base reserve at that price is worth the quote reserve.
  const reserveUnits = decimalToUnits(reserves.quoteReserve);
  const totalUnits = 2n * reserveUnits;
  return {
    reserveValue: unitsToDecimal(reserveUnits),
    totalValue: unitsToDecimal(totalUnits),
    lpTokenValue: isPositiveDecimal(reserves.lpTokenSupply)
      ? toSignificantQuotient(totalUnits, decimalToUnits(reserves.lpTokenSupply))
      : undefined,
  };
}

/** The part as a whole percentage of the total, such as `50%`. */
export function formatValueShare(part: string, total: string) {
  const totalUnits = decimalToUnits(total);
  return `${String((decimalToUnits(part) * 100n + totalUnits / 2n) / totalUnits)}%`;
}

/** The LP supply that holders can redeem: the total less the seed's locked supply, if the supplies are valid. */
export function findCirculatingSupply({ lpTokenSupply, lockedSupply }: PoolReserves) {
  if (![lpTokenSupply, lockedSupply].every((supply) => isQuantized(supply, DAML_DECIMAL_PLACES))) return;
  const circulating = decimalToUnits(lpTokenSupply) - decimalToUnits(lockedSupply);
  return circulating < 0n ? undefined : unitsToDecimal(circulating);
}

/** A party hint longer than this shows its first characters only. */
const SHORT_PARTY_HINT_LENGTH = 12;

/**
 * A Canton party ID shortened for a table cell: its hint, cut after twelve characters, and the ends of its namespace,
 * such as `demo-dvv::1220…7fa1` or `dex_patagon…::1220…199b`.
 */
export function formatShortPartyId(partyId: string) {
  const separator = partyId.lastIndexOf('::');
  if (separator < 0) return formatShortId(partyId);
  const hint = partyId.slice(0, separator);
  const shownHint = hint.length > SHORT_PARTY_HINT_LENGTH ? `${hint.slice(0, SHORT_PARTY_HINT_LENGTH - 1)}…` : hint;
  const namespace = truncateMiddle(partyId.slice(separator + 2), { headLength: 4, tailLength: 4 });
  return `${shownHint}::${namespace}`;
}

/**
 * A Canton party ID shortened to its hint, cut after eleven characters when it is longer than twelve, and the last
 * four characters of the ID, such as `dex_bob…6789`, as the request tables show it.
 */
export function formatCompactPartyId(partyId: string) {
  const separator = partyId.lastIndexOf('::');
  if (separator < 0) return formatRequestReference(partyId);
  const hint = partyId.slice(0, separator);
  const shownHint = hint.length > SHORT_PARTY_HINT_LENGTH ? hint.slice(0, SHORT_PARTY_HINT_LENGTH - 1) : hint;
  return `${shownHint}…${partyId.slice(-COMPACT_ID_END_LENGTH)}`;
}

/** Up to two capital letters from the first words of a name, such as `AC` for Andes Capital. */
export function getInitials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}` : (words[0]?.slice(0, 2) ?? '');
  return letters.toUpperCase() || '?';
}

/** The browser's calendar day of a moment, such as `2026-12-21`. */
export function getLocalDayKey(time: Date) {
  const month = String(time.getMonth() + 1).padStart(2, '0');
  const day = String(time.getDate()).padStart(2, '0');
  return `${String(time.getFullYear())}-${month}-${day}`;
}

/** The last `count` calendar days in the browser's time zone, oldest first, ending with the day of `now`. */
export function listLocalDays(count: number, now: Date) {
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (count - 1 - index));
    return { key: getLocalDayKey(day), date: day };
  });
}

/** How many of the moments fall on each of the days, in the days' order. Moments on other days are left out. */
export function countByLocalDay(times: readonly string[], days: readonly { key: string }[]) {
  const counts = new Map(days.map(({ key }) => [key, 0]));
  for (const time of times) {
    const key = getLocalDayKey(new Date(time));
    const count = counts.get(key);
    if (count !== undefined) counts.set(key, count + 1);
  }
  return days.map(({ key }) => counts.get(key) ?? 0);
}
