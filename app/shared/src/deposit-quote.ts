import {
  DAML_DECIMAL_PLACES,
  MAX_DECIMAL_UNITS,
  decimalToUnits,
  isPositiveDecimal,
  isSameAmount,
  unitsToDecimal,
} from './api/amounts.js';
import type { DepositQuote, DepositQuoteInput } from './api/deposit-requests.js';
import {
  BASIS_POINTS,
  isLiquidityBps,
  isQuotablePool,
  isQuotedAtPrecision,
  type QuotablePool,
} from './api/liquidity.js';

const DECIMAL_UNIT = decimalToUnits('1');
const BASIS_POINTS_BIGINT = BigInt(BASIS_POINTS);

type QuotedAmounts = Omit<DepositQuote, 'input' | 'stateCid' | 'settlementDeadline'>;
type QuoteResult =
  | { outcome: 'quoted'; amounts: QuotedAmounts }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-tolerance' };

function divideUp(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

const toTokenStep = (places: number) => 10n ** BigInt(DAML_DECIMAL_PLACES - places);

/** Whether a quote preserves the entered budget and the selected tolerance, and centres its price band on its budgets. */
function isWithinDepositLimits(quote: QuotedAmounts & Pick<DepositQuote, 'input'>): boolean {
  const { input, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio } = quote;
  const { baseDecimals, quoteDecimals } = quote;
  if (
    !isLiquidityBps(input.slippageBps) ||
    ![input.amount, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio].every(isPositiveDecimal) ||
    !isQuotedAtPrecision(quote)
  )
    return false;
  const enteredBudget = input.side === 'base' ? baseAmount : quoteAmount;
  const tolerance = BigInt(input.slippageBps);
  const lower = BASIS_POINTS_BIGINT - tolerance;
  const upper = BASIS_POINTS_BIGINT + tolerance;
  const min = decimalToUnits(minRatio);
  const max = decimalToUnits(maxRatio);
  const base = decimalToUnits(baseAmount);
  const quoted = decimalToUnits(quoteAmount);
  // The paired budget rounds up to its token step, so the budgets' ratio may leave the band by one step of that token.
  const [baseSlack, quoteSlack] =
    input.side === 'base' ? [0n, toTokenStep(quoteDecimals)] : [toTokenStep(baseDecimals), 0n];
  return (
    isSameAmount(enteredBudget, input.amount) &&
    decimalToUnits(minLpOut) === divideUp(decimalToUnits(expectedLpAmount) * lower, BASIS_POINTS_BIGINT) &&
    min <= max &&
    // Rounding the two endpoints outwards can enlarge the band by less than two grid units.
    max * lower - min * upper < lower + upper &&
    (base - baseSlack) * min <= (quoted + quoteSlack) * DECIMAL_UNIT &&
    (quoted - quoteSlack) * DECIMAL_UNIT <= (base + baseSlack) * max
  );
}

/** Checks a venue quote before the trader reviews it: see `isWithinDepositLimits`. */
export function verifyDepositLimits(quote: QuotedAmounts & Pick<DepositQuote, 'input'>): void {
  if (!isWithinDepositLimits(quote)) throw new Error('The deposit quote does not preserve your amount and tolerance.');
}

/** Quote a funded pool using Lib.Liquidity.depositAmounts: shares round down and token costs round up. */
export function calculateDepositQuote(input: DepositQuoteInput, state: QuotablePool): QuoteResult {
  if (!isLiquidityBps(input.slippageBps)) return { outcome: 'invalid-tolerance' };
  if (!isPositiveDecimal(input.amount)) return { outcome: 'invalid-amount' };
  if (!isQuotablePool(state)) return { outcome: 'invalid-pool' };
  const { baseDecimals, quoteDecimals } = state;

  const baseReserve = decimalToUnits(state.baseReserve);
  const quoteReserve = decimalToUnits(state.quoteReserve);
  const supply = decimalToUnits(state.lpTokenSupply);
  const fromBase = input.side === 'base';
  const baseStep = toTokenStep(baseDecimals);
  const quoteStep = toTokenStep(quoteDecimals);
  const [enteredReserve, pairedReserve, enteredStep, pairedStep] = fromBase
    ? [baseReserve, quoteReserve, baseStep, quoteStep]
    : [quoteReserve, baseReserve, quoteStep, baseStep];
  const enteredAmount = decimalToUnits(input.amount);
  const shares = (enteredAmount * supply) / enteredReserve;
  const pairedAmount = divideUp(shares * pairedReserve, supply * pairedStep) * pairedStep;

  const tolerance = BigInt(input.slippageBps);
  const scaledQuote = quoteReserve * DECIMAL_UNIT;
  const denominator = baseReserve * BASIS_POINTS_BIGINT;
  const minRatio = (scaledQuote * (BASIS_POINTS_BIGINT - tolerance)) / denominator || 1n;
  const maxRatio = divideUp(scaledQuote * (BASIS_POINTS_BIGINT + tolerance), denominator);
  // DepositTerms requires a positive minimum. Both reserve comparisons must fit a Daml Decimal.
  const maxQuote = (baseReserve * maxRatio) / DECIMAL_UNIT;
  if (baseReserve * minRatio > scaledQuote || maxRatio > MAX_DECIMAL_UNITS || maxQuote > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-pool' };
  // The ledger computes shares for both budgets before choosing the smaller result.
  if (enteredAmount % enteredStep !== 0n || shares === 0n) return { outcome: 'invalid-amount' };
  if (pairedAmount > MAX_DECIMAL_UNITS || (pairedAmount * supply) / pairedReserve > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-amount' };
  // Settlement adds the deposit to the reserves and its shares to the supply.
  const settled = [enteredReserve + enteredAmount, pairedReserve + pairedAmount, supply + shares];
  if (settled.some((total) => total > MAX_DECIMAL_UNITS)) return { outcome: 'invalid-amount' };
  const amounts = {
    baseAmount: unitsToDecimal(fromBase ? enteredAmount : pairedAmount),
    quoteAmount: unitsToDecimal(fromBase ? pairedAmount : enteredAmount),
    expectedLpAmount: unitsToDecimal(shares),
    baseDecimals,
    quoteDecimals,
    minLpOut: unitsToDecimal(divideUp(shares * (BASIS_POINTS_BIGINT - tolerance), BASIS_POINTS_BIGINT)),
    minRatio: unitsToDecimal(minRatio),
    maxRatio: unitsToDecimal(maxRatio),
  };
  // Share rounding can move the budgets' ratio further than one token step only when one LP share is worth more
  // than 10^10 steps of the paired token. The trader's client would reject such a quote.
  if (!isWithinDepositLimits({ input, ...amounts })) return { outcome: 'invalid-pool' };
  // Withdrawals round down, so the new shares must redeem for at least one step of each token.
  if (shares * baseReserve < supply * baseStep || shares * quoteReserve < supply * quoteStep)
    return { outcome: 'invalid-amount' };
  return { outcome: 'quoted', amounts };
}
