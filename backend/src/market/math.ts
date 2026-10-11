/** Exact decimal arithmetic for pool amounts, sub-token fees and USD estimates. */
import { plainText } from '../platform/decimal.js';
import type { WindowTotals } from './model.js';

interface Decimal {
  readonly units: bigint;
  readonly scale: number;
}

function decimal(value: string): Decimal {
  const match = /^(\d+)(?:\.(\d{1,40}))?$/.exec(value);
  if (!match || (match[1]?.length ?? 0) > 100) throw new Error('Invalid market decimal');
  const fraction = match[2] ?? '';
  return { units: BigInt(`${match[1] ?? ''}${fraction}`), scale: fraction.length };
}

function scaled(value: Decimal, scale: number): bigint {
  return value.units * 10n ** BigInt(scale - value.scale);
}

export function sumExact(values: readonly string[]): string {
  const parsed = values.map(decimal);
  const scale = Math.max(0, ...parsed.map((value) => value.scale));
  return plainText(
    parsed.reduce((sum, value) => sum + scaled(value, scale), 0n),
    scale,
  );
}

export function multiplyExact(left: string, right: string): string {
  const a = decimal(left);
  const b = decimal(right);
  return plainText(a.units * b.units, a.scale + b.scale);
}

/** A nonnegative ratio at ten fractional digits, rounded down. */
export function ratioDecimal(numerator: string, denominator: string): string | null {
  const a = decimal(numerator);
  const b = decimal(denominator);
  if (b.units === 0n) return null;
  return plainText((a.units * 10n ** BigInt(b.scale + 10)) / (b.units * 10n ** BigInt(a.scale)), 10);
}

/** Both instrument prices must be available; a token symbol never substitutes for one. */
export function usdTotal(base: string, quote: string, baseUsd: string | null, quoteUsd: string | null): string | null {
  if (baseUsd === null || quoteUsd === null) return null;
  return sumExact([multiplyExact(base, baseUsd), multiplyExact(quote, quoteUsd)]);
}

export function annualizedApr(feesUsd: string | null, tvlUsd: string | null): string | null {
  if (feesUsd === null || tvlUsd === null) return null;
  return ratioDecimal(multiplyExact(feesUsd, '36500'), tvlUsd);
}

export interface ConfirmedTrade {
  readonly amountIn: string;
  readonly side: 'BASE' | 'QUOTE';
  readonly feeBps: string | null;
  readonly actualFeeAmount: string | null;
}

function feeRate(value: string): string {
  const parsed = decimal(value);
  const unit = 10n ** BigInt(parsed.scale);
  if (parsed.units % unit !== 0n || parsed.units >= 10_000n * unit) throw new Error('Invalid execution fee');
  return plainText(parsed.units, parsed.scale);
}

/** Unknown legacy fees stay unknown, while their gross input volume remains usable. */
export function aggregateSwaps(trades: readonly ConfirmedTrade[]): WindowTotals & { readonly feeBps: string | null } {
  const base = trades.filter((trade) => trade.side === 'BASE');
  const quote = trades.filter((trade) => trade.side === 'QUOTE');
  const known = trades.filter(
    (trade): trade is ConfirmedTrade & { feeBps: string; actualFeeAmount: string } =>
      trade.feeBps !== null && trade.actualFeeAmount !== null,
  );
  for (const trade of known) {
    const rate = feeRate(trade.feeBps);
    const fee = trade.actualFeeAmount;
    // Fees can be finer than scale 10, so compare by multiplication before division.
    if (sumExact([multiplyExact(fee, '10000')]) !== sumExact([multiplyExact(trade.amountIn, rate)])) {
      throw new Error('Confirmed fee differs from its execution rate');
    }
  }
  const complete = known.length === trades.length;
  const rates = new Set(trades.map((trade) => (trade.feeBps === null ? null : feeRate(trade.feeBps))));
  return {
    swapCount: trades.length,
    knownFeeSwapCount: known.length,
    baseVolume: sumExact(base.map((trade) => trade.amountIn)),
    quoteVolume: sumExact(quote.map((trade) => trade.amountIn)),
    baseFees: complete
      ? sumExact(known.filter((trade) => trade.side === 'BASE').map((trade) => trade.actualFeeAmount))
      : null,
    quoteFees: complete
      ? sumExact(known.filter((trade) => trade.side === 'QUOTE').map((trade) => trade.actualFeeAmount))
      : null,
    feeBps: rates.size === 1 ? ([...rates][0] ?? null) : null,
  };
}
