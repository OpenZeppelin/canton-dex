import {
  BASIS_POINTS,
  calculateLiquidityRatio,
  decimalToUnits,
  isLiquidityBps,
  isPositiveDecimal,
  isQuantized,
  isQuotedAtPrecision,
  unitsToDecimal,
  type SwapSnapshot,
  type SwapTerms,
} from '@canton-dex/shared';

export type SwapDirection = SwapTerms['direction'];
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
  const whole = String(BASIS_POINTS);
  const netIn = calculateLiquidityRatio(inputDecimals, 'down', amountIn, String(BASIS_POINTS - feeBps), whole);
  const net = decimalToUnits(netIn);
  const amountOut = calculateLiquidityRatio(outputDecimals, 'down', netIn, reserveOut, unitsToDecimal(reserve + net));
  if (!isPositiveDecimal(amountOut)) return { outcome: 'invalid-amount' };
  return {
    outcome: 'quoted',
    amounts: {
      amountOut,
      minOut: calculateLiquidityRatio(outputDecimals, 'up', amountOut, String(BASIS_POINTS - toleranceBps), whole),
      feeAmount: unitsToDecimal(gross - net),
    },
  };
}
