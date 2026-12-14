import {
  calculateMinimumPayout,
  calculateSwapOutput,
  isLiquidityBps,
  type SwapDirection,
  type SwapPricingPool,
} from '@canton-dex/shared';

/** Applies the trader's tolerance and rounds up the minimum to the output token's precision. */
export function calculateSwapQuote(
  { direction, amountIn, toleranceBps }: { direction: SwapDirection; amountIn: string; toleranceBps: number },
  pool: SwapPricingPool,
):
  | { outcome: 'quoted'; amounts: { amountOut: string; minOut: string; feeAmount: string } }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-tolerance' } {
  if (!isLiquidityBps(toleranceBps)) return { outcome: 'invalid-tolerance' };
  const price = calculateSwapOutput({ direction, amountIn }, pool);
  if (price.outcome !== 'priced') return price;
  const { amountOut, feeAmount, outputDecimals } = price;
  const minOut = calculateMinimumPayout(amountOut, toleranceBps, outputDecimals);
  return { outcome: 'quoted', amounts: { amountOut, minOut, feeAmount } };
}
