import { DECIMAL, decimalToUnits, isPositiveDecimal, isQuantized, isTokenPrecision } from './api/amounts.js';
import { calculateMinimumPayouts, calculateRedemption, type PoolReserves, type Redemption } from './api/liquidity.js';
import type { WithdrawalQuote, WithdrawalQuoteInput } from './api/withdrawals.js';

/** The highest tolerance a trader may sign: a payout may settle at most half below its estimate. */
export const MAX_TOLERANCE_BPS = 5_000;

export function isWithdrawalTolerance(toleranceBps: number): boolean {
  return Number.isInteger(toleranceBps) && toleranceBps >= 0 && toleranceBps <= MAX_TOLERANCE_BPS;
}

type WithdrawalPoolState = Pick<PoolReserves, 'baseReserve' | 'quoteReserve' | 'lpTokenSupply'> & {
  baseDecimals: number;
  quoteDecimals: number;
};

/** The withdrawal amounts the trader signs: the payouts at the current reserves and the least each may settle at. */
type QuotedPayouts = Pick<
  WithdrawalQuote,
  'baseAmount' | 'quoteAmount' | 'minBaseOut' | 'minQuoteOut' | 'baseDecimals' | 'quoteDecimals'
>;

/**
 * Quotes a withdrawal of `lpAmount` from the pool: each payout rounds down to its token's precision and its minimum is
 * `toleranceBps` below it. An amount above the LP supply, or one that pays nothing of either token, cannot be withdrawn:
 * settlement skips a request with a zero payout.
 */
export function calculateWithdrawalQuote(
  { lpAmount, toleranceBps }: Pick<WithdrawalQuoteInput, 'lpAmount' | 'toleranceBps'>,
  state: WithdrawalPoolState,
):
  | { outcome: 'quoted'; amounts: QuotedPayouts }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-tolerance' } {
  if (!isWithdrawalTolerance(toleranceBps)) return { outcome: 'invalid-tolerance' };
  const { baseDecimals, quoteDecimals, lpTokenSupply } = state;
  if (!isPositiveDecimal(lpTokenSupply)) return { outcome: 'invalid-pool' };
  if (!isPositiveDecimal(lpAmount) || decimalToUnits(lpAmount) > decimalToUnits(lpTokenSupply))
    return { outcome: 'invalid-amount' };
  let redemption: Redemption;
  try {
    redemption = calculateRedemption(state, lpAmount, { baseDecimals, quoteDecimals });
  } catch {
    return { outcome: 'invalid-pool' };
  }
  if (![redemption.baseAmount, redemption.quoteAmount].every(isPositiveDecimal)) return { outcome: 'invalid-amount' };
  const minimum = calculateMinimumPayouts(redemption, toleranceBps, { baseDecimals, quoteDecimals });
  return {
    outcome: 'quoted',
    amounts: {
      ...redemption,
      minBaseOut: minimum.baseAmount,
      minQuoteOut: minimum.quoteAmount,
      baseDecimals,
      quoteDecimals,
    },
  };
}

/**
 * Checks a venue's withdrawal quote before the trader reviews it: positive payouts at their tokens' precision, and minima
 * exactly the tolerance below them. The payouts themselves come from reserves the trader cannot see.
 */
export function verifyWithdrawalLimits({ input, ...amounts }: Pick<WithdrawalQuote, 'input'> & QuotedPayouts): void {
  const { baseAmount, quoteAmount, minBaseOut, minQuoteOut, baseDecimals, quoteDecimals } = amounts;
  const message = 'The withdrawal quote does not preserve your tolerance.';
  if (
    !isPositiveDecimal(input.lpAmount) ||
    ![baseAmount, quoteAmount].every(isPositiveDecimal) ||
    ![minBaseOut, minQuoteOut].every((amount) => DECIMAL.test(amount)) ||
    ![baseDecimals, quoteDecimals].every(isTokenPrecision) ||
    !isQuantized(baseAmount, baseDecimals) ||
    !isQuantized(quoteAmount, quoteDecimals) ||
    !isWithdrawalTolerance(input.toleranceBps)
  )
    throw new Error(message);
  const minimum = calculateMinimumPayouts({ baseAmount, quoteAmount }, input.toleranceBps, amounts);
  if (
    decimalToUnits(minimum.baseAmount) !== decimalToUnits(minBaseOut) ||
    decimalToUnits(minimum.quoteAmount) !== decimalToUnits(minQuoteOut)
  )
    throw new Error(message);
}
