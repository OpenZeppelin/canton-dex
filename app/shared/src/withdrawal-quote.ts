import { DECIMAL, decimalToUnits, isPositiveDecimal, isSameAmount } from './api/amounts.js';
import {
  calculateMinimumPayouts,
  calculateRedemption,
  isLiquidityBps,
  isQuotablePool,
  isQuotedAtPrecision,
  type QuotablePool,
} from './api/liquidity.js';
import type { WithdrawalQuote, WithdrawalQuoteInput } from './api/withdrawals.js';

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
  pool: QuotablePool,
):
  | { outcome: 'quoted'; amounts: QuotedPayouts }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-tolerance' } {
  if (!isLiquidityBps(toleranceBps)) return { outcome: 'invalid-tolerance' };
  if (!isQuotablePool(pool)) return { outcome: 'invalid-pool' };
  if (!isPositiveDecimal(lpAmount) || decimalToUnits(lpAmount) > decimalToUnits(pool.lpTokenSupply))
    return { outcome: 'invalid-amount' };
  const redemption = calculateRedemption(pool, lpAmount, pool);
  if (![redemption.baseAmount, redemption.quoteAmount].every(isPositiveDecimal)) return { outcome: 'invalid-amount' };
  const minimum = calculateMinimumPayouts(redemption, toleranceBps, pool);
  const { baseDecimals, quoteDecimals } = pool;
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
  const message = 'The withdrawal quote does not preserve your tolerance.';
  if (
    !isPositiveDecimal(input.lpAmount) ||
    !isLiquidityBps(input.toleranceBps) ||
    !isQuotedAtPrecision(amounts) ||
    ![amounts.baseAmount, amounts.quoteAmount].every(isPositiveDecimal) ||
    ![amounts.minBaseOut, amounts.minQuoteOut].every((amount) => DECIMAL.test(amount))
  )
    throw new Error(message);
  const minimum = calculateMinimumPayouts(amounts, input.toleranceBps, amounts);
  if (!isSameAmount(minimum.baseAmount, amounts.minBaseOut) || !isSameAmount(minimum.quoteAmount, amounts.minQuoteOut))
    throw new Error(message);
}
