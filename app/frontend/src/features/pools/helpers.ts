import {
  DexClientError,
  type Balance,
  type CancelReason,
  type LiquidityRequestState,
  type LiquidityRequestSummary,
  type PoolSummary,
  type Position,
  type SwapRecovery,
  type SwapRequest,
  type SwapSettlement,
} from '@canton-dex/client';
import { DAML_DECIMAL_PLACES, decimalToUnits, MAX_SETTLEMENT_DEFERRALS, unitsToDecimal } from '@canton-dex/shared';

export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';
export const positionLoadErrorMessage = 'Could not load your position';
export const swapSnapshotLoadErrorMessage = 'Could not load the pool data';
export const swapReservesConflictMessage =
  'The venue reported different reserves for the same pool state, so the swap cannot be reviewed.';
export const poolPausedLabel = 'Paused by the operator: new requests open once it resumes';
export const operatorPoolPausedLabel = 'Paused: requests queue, nothing settles';
export const poolRunningLabel = 'Running';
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

/** The trader's status line for the pool: their access, then the operator's pause. */
export function getPoolStatusLabel({ hasPoolAccess, paused }: PoolSummary, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  if (!hasPoolAccess) return 'Access required';
  return paused ? poolPausedLabel : 'Access approved';
}

export function formatPoolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError
    ? 'Spot price unavailable'
    : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}

/**
 * The trader's position in one pool as the last read of the positions shows it. Only a read that succeeded last is
 * current; after a failed read the position is unknown. A current `position` is undefined when the trader holds no LP.
 */
export type PositionRead =
  | { outcome: 'loading' }
  | { outcome: 'failed'; error: Error }
  | { outcome: 'current'; position: Position | undefined };

/** What the positions read says about this pool. Data that a later failed read made stale is dropped. */
export function getPositionRead(
  { data, error }: { data: Position[] | undefined; error: Error | undefined },
  poolId: string,
): PositionRead {
  if (error) return { outcome: 'failed', error };
  if (!data) return { outcome: 'loading' };
  return { outcome: 'current', position: data.find((candidate) => candidate.poolId === poolId) };
}

const SHARE_PERCENT_DECIMALS = 4;

/**
 * A holder's share of the pool as a percentage with up to four decimal places, such as `4.1533%`. A holder's share
 * is never shown as zero: below the shown precision, including a share the backend rounded down to `0`, it reads
 * `<0.0001%`.
 */
export function formatPoolShare(share: string) {
  const percentUnits = (decimalToUnits(share) * 100n) / 10n ** BigInt(DAML_DECIMAL_PLACES - SHARE_PERCENT_DECIMALS);
  if (percentUnits === 0n) return `<${unitsToDecimal(1n, SHARE_PERCENT_DECIMALS)}%`;
  return `${unitsToDecimal(percentUnits, SHARE_PERCENT_DECIMALS)}%`;
}

/** A basis point is a hundredth of a percent. */
const PERCENT_DECIMALS_IN_BASIS_POINTS = 2;

/** Basis points as a percentage, such as `0.5%` for a tolerance or `0.3%` for a swap fee. */
export function formatBasisPoints(bps: number) {
  return `${unitsToDecimal(BigInt(bps), PERCENT_DECIMALS_IN_BASIS_POINTS)}%`;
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
  const base = pool?.baseSymbol ?? 'base';
  const quote = pool?.quoteSymbol ?? 'quote';
  const [symbolIn, symbolOut] = terms.direction === 'BaseToQuote' ? [base, quote] : [quote, base];
  const amountIn = `${terms.amountIn} ${symbolIn}`;
  const settled = settlement?.outcome === 'settled';
  const inputDone = settlement?.outcome === 'returned' || inputReturned;
  const outputDone = settlement?.outcome === 'returned' || outputReleased;
  return {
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
    ] satisfies { leg: SwapLeg; name: string; allocation: string; done: boolean; state: string; recover: string }[],
  };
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
  pool: PoolSummary | undefined,
) {
  return `${baseAmount} ${pool?.baseSymbol ?? 'base'} + ${quoteAmount} ${pool?.quoteSymbol ?? 'quote'}`;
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
