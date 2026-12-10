import { decimalToUnits, isPositiveDecimal, isQuantized, unitsToDecimal } from './api/amounts.js';
import {
  BASIS_POINTS,
  calculateLiquidityRatio,
  calculateMinimumPayout,
  isLiquidityBps,
  isQuotedAtPrecision,
} from './api/liquidity.js';
import type { SwapSnapshot } from './api/swaps.js';

/** Which pool token the trader pays, as `Lib.Swap.SwapDirection` names it. */
export type SwapDirection = 'BaseToQuote' | 'QuoteToBase';
type SwapQuotePool = Pick<SwapSnapshot, 'baseReserve' | 'quoteReserve' | 'baseDecimals' | 'quoteDecimals' | 'feeBps'>;

/** Matches Lib.Math.calculateSwapOutput for an exact input. The minimum payout rounds up after applying tolerance. */
export function calculateSwapQuote(
  { direction, amountIn, toleranceBps }: { direction: SwapDirection; amountIn: string; toleranceBps: number },
  { baseReserve, quoteReserve, baseDecimals, quoteDecimals, feeBps }: SwapQuotePool,
):
  | { outcome: 'quoted'; amounts: { amountOut: string; minOut: string; feeAmount: string } }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-tolerance' } {
  if (!isLiquidityBps(toleranceBps)) return { outcome: 'invalid-tolerance' };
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
  const netIn = calculateLiquidityRatio(
    inputDecimals,
    'down',
    amountIn,
    String(BASIS_POINTS - feeBps),
    String(BASIS_POINTS),
  );
  const net = decimalToUnits(netIn);
  const amountOut = calculateLiquidityRatio(outputDecimals, 'down', netIn, reserveOut, unitsToDecimal(reserve + net));
  if (!isPositiveDecimal(amountOut)) return { outcome: 'invalid-amount' };
  return {
    outcome: 'quoted',
    amounts: {
      amountOut,
      minOut: calculateMinimumPayout(amountOut, toleranceBps, outputDecimals),
      feeAmount: unitsToDecimal(gross - net),
    },
  };
}
