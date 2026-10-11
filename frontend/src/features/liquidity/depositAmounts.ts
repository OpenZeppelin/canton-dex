import { DECIMAL_SCALE, type PoolDetail, type TokenBalance } from '../../lib/api/types';
import { decimalText, isLedgerDecimal, parseDecimal } from '../../lib/decimal';

export type DepositSide = 'base' | 'quote';
export interface DepositPair {
  base: string;
  quote: string;
}
export interface DepositMaximum extends DepositPair {
  side: DepositSide;
}

const UNIT = 10n ** BigInt(DECIMAL_SCALE);
const MAX_UNITS = 10n ** 38n - 1n;
// The first deposit must mint more than the permanently locked 0.0000001 LP.
const MINIMUM_INITIAL_PRODUCT = 1_001n ** 2n;

function units(raw: string | undefined): bigint | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  if (!isLedgerDecimal(text)) return undefined;
  const amount = parseDecimal(text)!;
  return amount.units * 10n ** BigInt(DECIMAL_SCALE - amount.scale);
}

function quantum(decimals: number | undefined): bigint | undefined {
  if (decimals === undefined || !Number.isInteger(decimals) || decimals < 0 || decimals > DECIMAL_SCALE) {
    return undefined;
  }
  return 10n ** BigInt(DECIMAL_SCALE - decimals);
}

function poolAmounts(settings: PoolDetail['settings'] | undefined) {
  if (!settings) return undefined;
  const base = units(settings.baseReserve);
  const quote = units(settings.quoteReserve);
  const supply = units(settings.lpTokenSupply);
  const initialRatio = units(settings.initialRatio);
  if (base === undefined || quote === undefined || supply === undefined || !initialRatio) return undefined;
  if (supply === 0n ? base !== 0n || quote !== 0n : base === 0n || quote === 0n) return undefined;
  return { base, quote, supply, initialRatio };
}

function ratio(amount: bigint, numerator: bigint, denominator: bigint, step: bigint, roundUp: boolean) {
  const top = amount * numerator;
  const bottom = denominator * step;
  if (top > MAX_UNITS || bottom > MAX_UNITS || bottom <= 0n) return undefined;
  const quotient = top / bottom;
  const result = (quotient + (roundUp && top % bottom !== 0n ? 1n : 0n)) * step;
  return result <= MAX_UNITS ? result : undefined;
}

function minimum(first: bigint, ...rest: bigint[]): bigint {
  return rest.reduce((smallest, value) => (value < smallest ? value : smallest), first);
}

/** Matches both inputs to the same LP share, using the ledger's token rounding. The venue still quotes them. */
export function pairedDepositAmounts(
  settings: PoolDetail['settings'] | undefined,
  side: DepositSide,
  rawAmount: string,
  baseDecimals: number | undefined,
  quoteDecimals: number | undefined,
): DepositPair | undefined {
  const current = poolAmounts(settings);
  const amount = units(rawAmount);
  const baseStep = quantum(baseDecimals);
  const quoteStep = quantum(quoteDecimals);
  if (!current || !amount || !baseStep || !quoteStep) return undefined;
  if (amount % (side === 'base' ? baseStep : quoteStep) !== 0n) return undefined;
  let base: bigint | undefined;
  let quote: bigint | undefined;
  if (current.supply === 0n) {
    base = side === 'base' ? amount : ratio(amount, UNIT, current.initialRatio, baseStep, false);
    if (!base) return undefined;
    quote = ratio(base, current.initialRatio, UNIT, quoteStep, true);
    if (!quote) return undefined;
    if (quote * UNIT > MAX_UNITS || current.initialRatio * baseStep > MAX_UNITS) return undefined;
    const product = base * quote;
    if (product < MINIMUM_INITIAL_PRODUCT || product > MAX_UNITS) return undefined;
  } else {
    const reserve = side === 'base' ? current.base : current.quote;
    const shares = ratio(amount, current.supply, reserve, 1n, false);
    if (!shares) return undefined;
    base = ratio(shares, current.base, current.supply, baseStep, true);
    quote = ratio(shares, current.quote, current.supply, quoteStep, true);
    if (!base || !quote) return undefined;
    if (base * current.supply > MAX_UNITS || quote * current.supply > MAX_UNITS) return undefined;
  }
  return {
    base: decimalText({ units: base, scale: DECIMAL_SCALE }),
    quote: decimalText({ units: quote, scale: DECIMAL_SCALE }),
  };
}

/** The largest matched pair both available balances can fund; locked holdings are excluded. */
export function maximumDepositAmounts(
  settings: PoolDetail['settings'] | undefined,
  side: DepositSide,
  baseBalance: TokenBalance | undefined,
  quoteBalance: TokenBalance | undefined,
): DepositMaximum | undefined {
  if (!settings || !baseBalance || !quoteBalance) return undefined;
  if (
    baseBalance.instrument.admin !== settings.baseInstrumentId.admin ||
    baseBalance.instrument.id !== settings.baseInstrumentId.id ||
    quoteBalance.instrument.admin !== settings.quoteInstrumentId.admin ||
    quoteBalance.instrument.id !== settings.quoteInstrumentId.id
  ) {
    return undefined;
  }
  const availableBase = units(baseBalance.available);
  const availableQuote = units(quoteBalance.available);
  if (!availableBase || !availableQuote) return undefined;
  for (const anchor of [side, side === 'base' ? 'quote' : 'base'] as const) {
    const amount = anchor === 'base' ? baseBalance.available : quoteBalance.available;
    const pair = pairedDepositAmounts(settings, anchor, amount, baseBalance.decimals, quoteBalance.decimals);
    if (pair && units(pair.base)! <= availableBase && units(pair.quote)! <= availableQuote) {
      return { ...pair, side: anchor };
    }
  }

  const current = poolAmounts(settings);
  const baseStep = quantum(baseBalance.decimals);
  const quoteStep = quantum(quoteBalance.decimals);
  if (!current || !baseStep || !quoteStep) return undefined;

  if (current.supply === 0n) {
    if (current.initialRatio * baseStep > MAX_UNITS) return undefined;
    const quoteBudget = (minimum(availableQuote, MAX_UNITS / UNIT) / quoteStep) * quoteStep;
    let high =
      minimum(availableBase, MAX_UNITS / current.initialRatio, (quoteBudget * UNIT) / current.initialRatio) / baseStep;
    let low = 0n;
    // Search the overflow bound; tiny candidates may not mint the minimum LP.
    while (low < high) {
      const middle = (low + high + 1n) / 2n;
      const base = middle * baseStep;
      const denominator = UNIT * quoteStep;
      const quote = ((base * current.initialRatio + denominator - 1n) / denominator) * quoteStep;
      if (base * quote <= MAX_UNITS) low = middle;
      else high = middle - 1n;
    }
    const pair = pairedDepositAmounts(
      settings,
      'base',
      decimalText({ units: low * baseStep, scale: DECIMAL_SCALE }),
      baseBalance.decimals,
      quoteBalance.decimals,
    );
    return pair ? { ...pair, side: 'base' } : undefined;
  }

  if (current.supply * baseStep > MAX_UNITS || current.supply * quoteStep > MAX_UNITS) return undefined;
  const baseBudget = (minimum(availableBase, MAX_UNITS / current.supply) / baseStep) * baseStep;
  const quoteBudget = (minimum(availableQuote, MAX_UNITS / current.supply) / quoteStep) * quoteStep;
  const shareLimit = minimum(
    (baseBudget * current.supply) / current.base,
    (quoteBudget * current.supply) / current.quote,
    MAX_UNITS / current.base,
    MAX_UNITS / current.quote,
  );
  let maximum: DepositMaximum | undefined;
  let maximumShares = 0n;
  for (const anchor of [side, side === 'base' ? 'quote' : 'base'] as const) {
    const reserve = anchor === 'base' ? current.base : current.quote;
    const budget = anchor === 'base' ? baseBudget : quoteBudget;
    const step = anchor === 'base' ? baseStep : quoteStep;
    // Cap the anchor before matching, so token rounding cannot exceed the LP limit.
    const amount = (minimum(budget, ((shareLimit + 1n) * reserve - 1n) / current.supply) / step) * step;
    const shares = (amount * current.supply) / reserve;
    if (shares <= maximumShares) continue;
    const pair = pairedDepositAmounts(
      settings,
      anchor,
      decimalText({ units: amount, scale: DECIMAL_SCALE }),
      baseBalance.decimals,
      quoteBalance.decimals,
    );
    if (pair) {
      maximum = { ...pair, side: anchor };
      maximumShares = shares;
    }
  }
  return maximum;
}

/** Quote tokens per base token, rounded to ten places for display. Amount calculations never use this value. */
export function depositRatio(settings: PoolDetail['settings'] | undefined): string | undefined {
  const current = poolAmounts(settings);
  if (!current) return undefined;
  const value =
    current.supply === 0n ? current.initialRatio : (current.quote * UNIT + current.base / 2n) / current.base;
  return value > 0n && value <= MAX_UNITS ? decimalText({ units: value, scale: DECIMAL_SCALE }) : undefined;
}
