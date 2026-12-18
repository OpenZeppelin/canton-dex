import { decimalToUnits, toDamlDecimal, type LiquidityAmounts, type LiquidityRequestKind } from '@canton-dex/shared';
import type { PoolLiquidity } from '../venue/pools.js';

/** The deadline by which the pool must settle the request, which its quote fixed. */
export const getRequestDeadline = ({ preparation }: { preparation: { quote: { settlementDeadline: string } } }) =>
  preparation.quote.settlementDeadline;

/**
 * The pool's liquidity after a settled deposit added its amounts or a settled withdrawal took them out. Throws a
 * `DecimalRangeError` when a deposit takes a reserve or the supply above the largest Daml `Decimal`.
 */
export function toSettledPoolLiquidity(
  pool: PoolLiquidity,
  { baseAmount, quoteAmount, lpAmount }: LiquidityAmounts,
  kind: LiquidityRequestKind,
): PoolLiquidity {
  const move = (balance: string, amount: string) =>
    toDamlDecimal(decimalToUnits(balance) + (kind === 'deposit' ? 1n : -1n) * decimalToUnits(amount));
  return {
    ...pool,
    baseReserve: move(pool.baseReserve, baseAmount),
    quoteReserve: move(pool.quoteReserve, quoteAmount),
    lpTokenSupply: move(pool.lpTokenSupply, lpAmount),
  };
}
