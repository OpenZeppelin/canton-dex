import { DAML_DECIMAL_PLACES, decimalToUnits, isPositiveDecimal, unitsToDecimal } from './api/amounts.js';
import type { DepositQuote, DepositQuoteInput } from './api/deposit-requests.js';

const DECIMAL_UNIT = decimalToUnits('1');
const MAX_DECIMAL_UNITS = 10n ** 38n - 1n;
const BASIS_POINTS = 10_000n;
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

/** Checks that a venue quote preserves the entered budget and the selected slippage. */
export function verifyDepositLimits(quote: QuotedAmounts & Pick<DepositQuote, 'input'>): void {
  const { input, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio } = quote;
  const message = 'The deposit quote does not preserve your amount and slippage.';
  if (
    !isDepositSlippage(input.slippageBps) ||
    ![input.amount, baseAmount, quoteAmount, expectedLpAmount, minLpOut, minRatio, maxRatio].every(isPositiveDecimal)
  )
    throw new Error(message);
  const enteredBudget = input.side === 'base' ? baseAmount : quoteAmount;
  const slippage = BigInt(input.slippageBps);
  const lower = BASIS_POINTS - slippage;
  const upper = BASIS_POINTS + slippage;
  const min = decimalToUnits(minRatio);
  const max = decimalToUnits(maxRatio);
  if (
    decimalToUnits(enteredBudget) !== decimalToUnits(input.amount) ||
    decimalToUnits(minLpOut) !== divideUp(decimalToUnits(expectedLpAmount) * lower, BASIS_POINTS) ||
    min > max ||
    // Rounding the two endpoints outwards can enlarge the band by less than two grid units.
    max * lower - min * upper >= lower + upper
  )
    throw new Error(message);
}

/** Quote a funded pool using Lib.Liquidity.depositAmounts: shares round down and token costs round up. */
export function calculateDepositQuote(input: DepositQuoteInput, state: DepositPoolState): QuoteResult {
  if (!isDepositSlippage(input.slippageBps)) return { outcome: 'invalid-slippage' };
  if (!isPositiveDecimal(input.amount)) return { outcome: 'invalid-amount' };
  const isValidPrecision = (places: number) => Number.isInteger(places) && places >= 0 && places <= DAML_DECIMAL_PLACES;
  if (
    ![state.baseReserve, state.quoteReserve, state.lpTokenSupply].every(isPositiveDecimal) ||
    ![state.baseDecimals, state.quoteDecimals].every(isValidPrecision)
  )
    return { outcome: 'invalid-pool' };

  const baseReserve = decimalToUnits(state.baseReserve);
  const quoteReserve = decimalToUnits(state.quoteReserve);
  const supply = decimalToUnits(state.lpTokenSupply);
  const fromBase = input.side === 'base';
  const baseStep = 10n ** BigInt(DAML_DECIMAL_PLACES - state.baseDecimals);
  const quoteStep = 10n ** BigInt(DAML_DECIMAL_PLACES - state.quoteDecimals);
  const [enteredReserve, pairedReserve, enteredStep, pairedStep] = fromBase
    ? [baseReserve, quoteReserve, baseStep, quoteStep]
    : [quoteReserve, baseReserve, quoteStep, baseStep];
  const enteredAmount = decimalToUnits(input.amount);
  const shares = (enteredAmount * supply) / enteredReserve;
  const pairedAmount = divideUp(shares * pairedReserve, supply * pairedStep) * pairedStep;

  const slippage = BigInt(input.slippageBps);
  const scaledQuote = quoteReserve * DECIMAL_UNIT;
  const denominator = baseReserve * BASIS_POINTS;
  const minRatio = (scaledQuote * (BASIS_POINTS - slippage)) / denominator || 1n;
  const maxRatio = divideUp(scaledQuote * (BASIS_POINTS + slippage), denominator);
  // DepositTerms requires a positive minimum. Both reserve comparisons must fit a Daml Decimal.
  const maxQuote = (baseReserve * maxRatio) / DECIMAL_UNIT;
  if (baseReserve * minRatio > scaledQuote || maxRatio > MAX_DECIMAL_UNITS || maxQuote > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-pool' };
  // The ledger computes shares for both budgets before choosing the smaller result.
  if (enteredAmount % enteredStep !== 0n || shares === 0n) return { outcome: 'invalid-amount' };
  if (pairedAmount > MAX_DECIMAL_UNITS || (pairedAmount * supply) / pairedReserve > MAX_DECIMAL_UNITS)
    return { outcome: 'invalid-amount' };
  return {
    outcome: 'quoted',
    amounts: {
      baseAmount: unitsToDecimal(fromBase ? enteredAmount : pairedAmount),
      quoteAmount: unitsToDecimal(fromBase ? pairedAmount : enteredAmount),
      expectedLpAmount: unitsToDecimal(shares),
      minLpOut: unitsToDecimal(divideUp(shares * (BASIS_POINTS - slippage), BASIS_POINTS)),
      minRatio: unitsToDecimal(minRatio),
      maxRatio: unitsToDecimal(maxRatio),
    },
  };
}
