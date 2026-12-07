import { DAML_DECIMAL_PLACES, decimalToUnits, unitsToDecimal } from './amounts.js';

/** The direction a ratio is rounded in at the token's precision, as `Lib.Math.Rounding` names it. */
export type Rounding = 'down' | 'up';

/** The pool's reserves and LP supply as decimal text, as `Pool` and `PoolState` record them. */
export interface PoolReserves {
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string;
  /** The seed's share of the supply. Nobody holds it, so it never redeems. */
  lockedSupply: string;
}

/** What an LP amount redeems to at the current reserves, each payout rounded down to its token's precision. */
export interface WithdrawalQuote {
  baseAmount: string;
  quoteAmount: string;
}

/** A trader's LP tokens of one pool: the amounts held, the share of the pool and what they redeem to today. */
export interface Position {
  poolId: string;
  lpAvailable: string;
  /** LP tokens committed to a pending settlement. */
  lpLocked: string;
  /** The fraction of the LP supply the trader holds, rounded down to ten decimal places. */
  share: string;
  redemption: WithdrawalQuote;
}

/**
 * `amount * numerator / denominator` rounded once to `decimals` places, as `Lib.Math.liquidityRatio` computes
 * it: payouts and share issuance round down, deposit costs round up. Throws on a negative amount, a
 * denominator that is not positive or a precision a token cannot have.
 */
export function calculateLiquidityRatio(
  decimals: number,
  rounding: Rounding,
  amount: string,
  numerator: string,
  denominator: string,
): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > DAML_DECIMAL_PLACES)
    throw new RangeError(`A token has between 0 and ${String(DAML_DECIMAL_PLACES)} decimals`);
  const product = decimalToUnits(amount) * decimalToUnits(numerator);
  const divisor = decimalToUnits(denominator);
  if (product < 0n || divisor <= 0n)
    throw new RangeError('The amounts must be nonnegative and the denominator positive');
  const quotient = product / divisor;
  const step = 10n ** BigInt(DAML_DECIMAL_PLACES - decimals);
  const roundedDown = (quotient / step) * step;
  const discarded = roundedDown !== quotient || product % divisor !== 0n;
  return unitsToDecimal(rounding === 'up' && discarded ? roundedDown + step : roundedDown);
}

/** What `lpAmount` redeems to from the reserves, each payout rounded down to its token's precision. */
export function quoteWithdrawal(
  reserves: PoolReserves,
  lpAmount: string,
  { baseDecimals, quoteDecimals }: { baseDecimals: number; quoteDecimals: number },
): WithdrawalQuote {
  return {
    baseAmount: calculateLiquidityRatio(baseDecimals, 'down', lpAmount, reserves.baseReserve, reserves.lpTokenSupply),
    quoteAmount: calculateLiquidityRatio(
      quoteDecimals,
      'down',
      lpAmount,
      reserves.quoteReserve,
      reserves.lpTokenSupply,
    ),
  };
}
