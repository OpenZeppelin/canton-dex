/**
 * Constant-product pricing with the rounding used by `Lib.Math.swapOutputAtScale`.
 * Amounts are bigint units of 10^-10, the precision of Daml `Decimal`.
 */
import { NUMERIC_SCALE, numericUnits, PLAIN_AMOUNT } from '../platform/decimal.js';
import { InvalidRequest } from '../platform/errors.js';
export { plainAmount } from '../platform/decimal.js';

/** Basis points in 100%. */
export const BPS = 10_000n;
const UNIT = 10n ** BigInt(NUMERIC_SCALE);

/** The size of one token quantum at `decimals` precision, in units. */
export function quantum(decimals: number): bigint {
  return 10n ** BigInt(NUMERIC_SCALE - decimals);
}

/**
 * Parses a plain amount, rejecting values the token's precision cannot represent exactly.
 * `allowZero` admits zero; the parser never rounds.
 */
export function tokenAmount(text: string, decimals: number, allowZero: boolean): bigint {
  if (!PLAIN_AMOUNT.test(text)) {
    throw new InvalidRequest('Use a plain decimal amount with at most 28 integer and ten fractional digits');
  }
  const units = numericUnits(text);
  if (units < (allowZero ? 0n : 1n) || units % quantum(decimals) !== 0n) {
    throw new InvalidRequest('Amount must be positive and fit the token precision');
  }
  return units;
}

/** Rounds a nonnegative `value` down to a multiple of the token quantum. */
export function floorTo(value: bigint, decimals: number): bigint {
  const step = quantum(decimals);
  return (value / step) * step;
}

/**
 * Computes swap output after the input fee, rounded down to the output token's precision.
 * `feeBps` uses ten-decimal units and must represent whole basis points below 10,000.
 */
export function swapOutput(
  reserveIn: bigint,
  reserveOut: bigint,
  amountIn: bigint,
  feeBps: bigint,
  outputDecimals: number,
): bigint {
  if (
    outputDecimals < 0 ||
    outputDecimals > NUMERIC_SCALE ||
    feeBps < 0n ||
    feeBps >= BPS * UNIT ||
    feeBps % UNIT !== 0n
  ) {
    throw new InvalidRequest('Unsupported pool fee or token precision');
  }
  if (reserveIn <= 0n || reserveOut <= 0n || amountIn <= 0n) throw new InvalidRequest('Pool amounts must be positive');
  const effective = amountIn * (BPS - feeBps / UNIT);
  return floorTo((reserveOut * effective) / (reserveIn * BPS + effective), outputDecimals);
}

/**
 * Rounds the minimum output up to the token precision, so quantization never widens
 * the requested slippage tolerance or drops a positive minimum to zero.
 */
export function minimumOut(expected: bigint, slippageBps: number, decimals: number): bigint {
  const step = quantum(decimals);
  const numerator = expected * (BPS - BigInt(slippageBps));
  const denominator = BPS * step;
  return ((numerator + denominator - 1n) / denominator) * step;
}
