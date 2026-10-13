import { compareDecimals, formatExact, fractionDigits, isLedgerDecimal, isZero, parseDecimal } from '../../lib/decimal';
import type {
  InstrumentId,
  PoolDetail,
  PoolSummary,
  Swap,
  SwapActivity,
  SwapDirection,
  TokenBalance,
} from '../../lib/api/types';

const FINAL = new Set<Swap['status']>(['SETTLED', 'WITHDRAWN', 'FAILED', 'CANCELLED']);
const PENDING_OPERATION = new Set<Swap['status']>([
  'SUBMITTING',
  'UNRESOLVED',
  'SETTLING',
  'WITHDRAWING',
  'WITHDRAWAL_UNRESOLVED',
  'CANCELLING',
]);

/** A command is awaiting ledger evidence; queued and unsigned requests can wait. */
export function hasPendingSwapOperation(request: Swap | undefined): boolean {
  return request !== undefined && PENDING_OPERATION.has(request.status);
}

export function swapFinished(request: Swap): boolean {
  return FINAL.has(request.status);
}

/**
 * True once a request that was never signed can no longer be signed.
 *
 * The venue reports no signing window on a request, so its settlement deadline
 * is the bound: after it, the venue refuses any signature for it.
 */
export function signatureLapsed(request: Swap, now: number = Date.now()): boolean {
  return request.status === 'PREPARED' && Date.parse(request.settlementDeadline) <= now;
}

/** A request lifecycle change means holdings may have moved. */
export function lifecycle(page: SwapActivity | undefined): string | undefined {
  return page?.items.map((swap) => `${swap.swapId}:${swap.status}:${swap.amountOut ?? ''}`).join('|');
}

/** Pools the trader may actually trade: in the catalogue, and granted on the ledger. */
export function eligiblePools(catalogue: readonly PoolSummary[], confirmedPoolIds: readonly string[]): PoolSummary[] {
  return catalogue.filter((pool) => confirmedPoolIds.includes(pool.poolId));
}

/** Which instrument is paid and which is received, for one direction. */
export function sidesOf(pool: PoolDetail, direction: SwapDirection): { input: InstrumentId; output: InstrumentId } {
  const { baseInstrumentId, quoteInstrumentId } = pool.settings;
  return direction === 'BaseToQuote'
    ? { input: baseInstrumentId, output: quoteInstrumentId }
    : { input: quoteInstrumentId, output: baseInstrumentId };
}

/** A token is its administrator and that administrator's own id, never its symbol alone. */
export function balanceOf(balances: readonly TokenBalance[], instrument: InstrumentId): TokenBalance | undefined {
  return balances.find(
    (balance) => balance.instrument.admin === instrument.admin && balance.instrument.id === instrument.id,
  );
}

/**
 * What to call an instrument on screen.
 *
 * The symbol comes from a balance where the trader holds one. Otherwise the
 * administrator's own id stands in, which is what identifies it anyway.
 */
export function instrumentLabel(balances: readonly TokenBalance[], instrument: InstrumentId): string {
  return balanceOf(balances, instrument)?.symbol ?? instrument.id;
}

export const AMOUNT_FORMAT_ERROR =
  'Use a dot for decimals, include the leading zero, and omit commas, signs, spaces and exponents.';

export function amountFormatHelp(decimals?: number): string {
  const example = decimals === 0 ? '1000' : decimals === 1 ? '0.5 or 1000.5' : '0.05 or 1000.5';
  const precision =
    decimals === undefined ? '' : decimals === 0 ? ' Whole numbers only.' : ` Up to ${decimals} decimal places.`;
  return `Use ${example}. No commas, signs or exponents.${precision}`;
}

/**
 * Why this amount cannot be sent, or undefined when it can.
 *
 * Everything is compared as a decimal string. A balance carries more digits
 * than a double holds, so none of this goes through a number.
 */
export function amountProblem(raw: string, balance: TokenBalance | undefined, symbol: string): string | undefined {
  const text = raw.trim();
  if (text === '') return 'Enter an amount.';
  // Only what the ledger can carry is checked here. How much a pool will
  // price is the venue's answer, not this form's.
  if (!isLedgerDecimal(text)) {
    return AMOUNT_FORMAT_ERROR;
  }
  const amount = parseDecimal(text)!;
  if (isZero(amount)) return 'Enter an amount above zero.';
  if (!balance) return `You hold no ${symbol}.`;
  if (fractionDigits(amount) > balance.decimals) {
    return `${symbol} has ${balance.decimals} decimal places.`;
  }
  const available = parseDecimal(balance.available);
  if (available && compareDecimals(amount, available) > 0) {
    return `You have ${formatExact(balance.available, balance.decimals)} ${symbol} available.`;
  }
  return undefined;
}

/** Why this slippage cannot be sent, or undefined when it can. */
export function slippageProblem(raw: string, maxBps: number): string | undefined {
  const text = raw.trim();
  if (!/^\d{1,4}$/.test(text)) return `Enter whole basis points, from 0 to ${maxBps}.`;
  return Number(text) > maxBps ? `Enter whole basis points, from 0 to ${maxBps}.` : undefined;
}
