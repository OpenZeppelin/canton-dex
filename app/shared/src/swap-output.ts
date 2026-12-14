import { decimalToUnits, isPositiveDecimal, isQuantized, unitsToDecimal } from './api/amounts.js';
import { BASIS_POINTS, calculateLiquidityRatio, isQuotedAtPrecision } from './api/liquidity.js';
import type { SwapSnapshot, SwapTerms } from './api/swaps.js';

export type SwapPricingPool = Pick<
  SwapSnapshot,
  'baseReserve' | 'quoteReserve' | 'baseDecimals' | 'quoteDecimals' | 'feeBps'
>;

/** Matches Lib.Math.calculateSwapOutput for an exact input. */
export function calculateSwapOutput(
  { direction, amountIn }: Pick<SwapTerms, 'direction' | 'amountIn'>,
  { baseReserve, quoteReserve, baseDecimals, quoteDecimals, feeBps }: SwapPricingPool,
):
  | { outcome: 'priced'; amountOut: string; feeAmount: string; outputDecimals: number }
  | { outcome: 'invalid-pool' | 'invalid-amount' } {
  if (
    !Number.isInteger(feeBps) ||
    feeBps < 0 ||
    feeBps >= BASIS_POINTS ||
    ![baseReserve, quoteReserve].every(isPositiveDecimal) ||
    !isQuotedAtPrecision({ baseAmount: baseReserve, quoteAmount: quoteReserve, baseDecimals, quoteDecimals })
  )
    return { outcome: 'invalid-pool' };

  const [reserveIn, reserveOut, inputDecimals, outputDecimals] =
    direction === 'BaseToQuote'
      ? ([baseReserve, quoteReserve, baseDecimals, quoteDecimals] as const)
      : ([quoteReserve, baseReserve, quoteDecimals, baseDecimals] as const);
  if (!isPositiveDecimal(amountIn) || !isQuantized(amountIn, inputDecimals)) return { outcome: 'invalid-amount' };
  const gross = decimalToUnits(amountIn);
  const reserve = decimalToUnits(reserveIn);
  // Settlement adds the full input, including its fee, to the reserve.
  if (!isPositiveDecimal(unitsToDecimal(reserve + gross))) return { outcome: 'invalid-amount' };
  const whole = String(BASIS_POINTS);
  const netIn = calculateLiquidityRatio(inputDecimals, 'down', amountIn, String(BASIS_POINTS - feeBps), whole);
  const net = decimalToUnits(netIn);
  const amountOut = calculateLiquidityRatio(outputDecimals, 'down', netIn, reserveOut, unitsToDecimal(reserve + net));
  if (!isPositiveDecimal(amountOut)) return { outcome: 'invalid-amount' };
  return { outcome: 'priced', amountOut, feeAmount: unitsToDecimal(gross - net), outputDecimals };
}
