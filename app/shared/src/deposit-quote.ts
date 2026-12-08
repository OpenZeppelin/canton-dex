import { DAML_DECIMAL_PLACES, decimalToUnits, isPositiveDecimal, isQuantized, unitsToDecimal } from './api/amounts.js';
import type { DepositQuote, DepositQuoteInput } from './api/deposit-requests.js';
import { BASIS_POINTS } from './api/liquidity.js';

const DECIMAL_UNIT = decimalToUnits('1');
const MAX_DECIMAL_UNITS = 10n ** 38n - 1n;
const BASIS_POINTS_BIGINT = BigInt(BASIS_POINTS);
export const MAX_DEPOSIT_SLIPPAGE_BPS = 5000;

interface DepositPoolState {
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string;
  baseDecimals: number;
  quoteDecimals: number;
}

type QuotedAmounts = Omit<DepositQuote, 'input' | 'stateCid' | 'settlementDeadline'>;
type QuoteResult =
  | { outcome: 'quoted'; amounts: QuotedAmounts }
  | { outcome: 'invalid-pool' | 'invalid-amount' | 'invalid-slippage' };

function divideUp(numerator: bigint, denominator: bigint) {
  return (numerator + denominator - 1n) / denominator;
}

export function isDepositSlippage(slippageBps: number): boolean {
  return Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps <= MAX_DEPOSIT_SLIPPAGE_BPS;
}

const isTokenPrecision = (places: number) => Number.isInteger(places) && places >= 0 && places <= DAML_DECIMAL_PLACES;
const toTokenStep = (places: number) => 10n ** BigInt(DAML_DECIMAL_PLACES - places);

/** Whether a quote preserves the entered budget and the selected slippage, and centres its price band on its budgets. */
function isWithinDepositLimits(quote: QuotedAmounts & Pick<DepositQuote, 'input'>): boolean {
  const { input, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio } = quote;
  const { baseDecimals, quoteDecimals } = quote;
  if (
    !isDepositSlippage(input.slippageBps) ||
    ![input.amount, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio].every(isPositiveDecimal) ||
    ![baseDecimals, quoteDecimals].every(isTokenPrecision) ||
    !isQuantized(baseAmount, baseDecimals) ||
    !isQuantized(quoteAmount, quoteDecimals)
  )
    return false;
  const enteredBudget = input.side === 'base' ? baseAmount : quoteAmount;
  const slippage = BigInt(input.slippageBps);
  const lower = BASIS_POINTS_BIGINT - slippage;
  const upper = BASIS_POINTS_BIGINT + slippage;
  const min = decimalToUnits(minRatio);
  const max = decimalToUnits(maxRatio);
  const base = decimalToUnits(baseAmount);
  const quoted = decimalToUnits(quoteAmount);
  // The paired budget rounds up to its token step, so the budgets' ratio may leave the band by one step of that token.
  const [baseSlack, quoteSlack] =
    input.side === 'base' ? [0n, toTokenStep(quoteDecimals)] : [toTokenStep(baseDecimals), 0n];
  return (
    decimalToUnits(enteredBudget) === decimalToUnits(input.amount) &&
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
  if (!isWithinDepositLimits(quote)) throw new Error('The deposit quote does not preserve your amount and slippage.');
}

/** Quote a funded pool using Lib.Liquidity.depositAmounts: shares round down and token costs round up. */
export function calculateDepositQuote(input: DepositQuoteInput, state: DepositPoolState): QuoteResult {
  if (!isDepositSlippage(input.slippageBps)) return { outcome: 'invalid-slippage' };
  if (!isPositiveDecimal(input.amount)) return { outcome: 'invalid-amount' };
  const { baseDecimals, quoteDecimals } = state;
  if (
    ![state.baseReserve, state.quoteReserve, state.lpTokenSupply].every(isPositiveDecimal) ||
    ![baseDecimals, quoteDecimals].every(isTokenPrecision)
  )
    return { outcome: 'invalid-pool' };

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

  const slippage = BigInt(input.slippageBps);
  const scaledQuote = quoteReserve * DECIMAL_UNIT;
  const denominator = baseReserve * BASIS_POINTS_BIGINT;
  const minRatio = (scaledQuote * (BASIS_POINTS_BIGINT - slippage)) / denominator || 1n;
  const maxRatio = divideUp(scaledQuote * (BASIS_POINTS_BIGINT + slippage), denominator);
  // DepositTerms requires a positive minimum. Both reserve comparisons must fit a Daml Decimal.
  const maxQuote = (baseReserve * maxRatio) / DECIMAL_UNIT;
  if (baseReserve * minRatio > scaledQuote || maxRatio > MAX_DECIMAL_UNITS || maxQuote > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-pool' };
  // The ledger computes shares for both budgets before choosing the smaller result.
  if (enteredAmount % enteredStep !== 0n || shares === 0n) return { outcome: 'invalid-amount' };
  if (pairedAmount > MAX_DECIMAL_UNITS || (pairedAmount * supply) / pairedReserve > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-amount' };
  const amounts = {
    baseAmount: unitsToDecimal(fromBase ? enteredAmount : pairedAmount),
    quoteAmount: unitsToDecimal(fromBase ? pairedAmount : enteredAmount),
    expectedLpAmount: unitsToDecimal(shares),
    baseDecimals,
    quoteDecimals,
    minLpOut: unitsToDecimal(divideUp(shares * (BASIS_POINTS_BIGINT - slippage), BASIS_POINTS_BIGINT)),
    minRatio: unitsToDecimal(minRatio),
    maxRatio: unitsToDecimal(maxRatio),
  };
  // Share rounding can move the budgets' ratio further than one token step only when one LP share is worth more
  // than 10^10 steps of the paired token. The trader's client would reject such a quote.
  if (!isWithinDepositLimits({ input, ...amounts })) return { outcome: 'invalid-pool' };
  return { outcome: 'quoted', amounts };
}
