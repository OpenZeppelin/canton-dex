import { Type, type Static } from '@sinclair/typebox';
import {
  DAML_DECIMAL_PLACES,
  DECIMAL,
  decimalToUnits,
  isPositiveDecimal,
  isQuantized,
  isTokenPrecision,
  toDamlDecimal,
} from './amounts.js';
import { contractIdText } from './helpers.js';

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

export interface PoolSummary {
  poolId: string;
  name: string;
  baseSymbol: string;
  quoteSymbol: string;
  /** The registry admin that issues each token: with the symbol, the token's instrument. */
  baseAdmin: string;
  quoteAdmin: string;
  /** The fractional digits an amount of each token may carry. */
  baseDecimals: number;
  quoteDecimals: number;
  /** True for a trader with an active grant or an operator with an active delegation covering the pool. */
  hasPoolAccess: boolean;
  /** Quote units per base unit, or null when the current pool state is unavailable. */
  spotPrice: string | null;
  /** The LP token's instrument and the registry admin that issues it: the venue's DVV. */
  lpSymbol: string;
  lpAdmin: string;
  /** The reserves and LP supply, or null when the current pool state is unavailable. */
  reserves: PoolReserves | null;
  /** True for a paused pool. */
  paused: boolean;
}

/** The pool the operator pauses or resumes. */
export const PoolReference = Type.Object({ poolId: contractIdText }, { additionalProperties: false });

export type PoolReference = Static<typeof PoolReference>;

/** Whether the pool is paused after the operator paused or resumed it. */
export type PoolPause = Pick<PoolSummary, 'poolId' | 'paused'>;

/** What an LP amount redeems to at the current reserves, each payout rounded down to its token's precision. */
export interface Redemption {
  baseAmount: string;
  quoteAmount: string;
}

/** The decimal places of each pool token, as the pool's token records state them. */
export interface TokenPrecisions {
  baseDecimals: number;
  quoteDecimals: number;
}

/** What a deposit or withdrawal quote reads of a pool. */
export type QuotablePool = Pick<PoolReserves, 'baseReserve' | 'quoteReserve' | 'lpTokenSupply'> & TokenPrecisions;

/** Whether the pool has positive reserves and supply, and precisions its tokens can have. */
export function isQuotablePool(pool: QuotablePool): boolean {
  return (
    [pool.baseReserve, pool.quoteReserve, pool.lpTokenSupply].every(isPositiveDecimal) &&
    [pool.baseDecimals, pool.quoteDecimals].every(isTokenPrecision)
  );
}

/** Whether both token amounts are decimal text at their tokens' precision, and the precisions are valid. */
export function isQuotedAtPrecision(quote: Redemption & TokenPrecisions): boolean {
  return (
    [quote.baseDecimals, quote.quoteDecimals].every(isTokenPrecision) &&
    isQuantized(quote.baseAmount, quote.baseDecimals) &&
    isQuantized(quote.quoteAmount, quote.quoteDecimals)
  );
}

/** A trader's LP tokens of one pool: the amounts held, the share of the pool and what they redeem to today. */
export interface Position {
  poolId: string;
  lpAvailable: string;
  /** LP tokens committed to a pending settlement. */
  lpLocked: string;
  /** The fraction of the LP supply the trader holds, rounded down to ten decimal places. */
  share: string;
  redemption: Redemption;
}

/** The decimal text as units, or a `RangeError` naming the argument that is not nonnegative decimal text. */
function parseUnits(name: string, value: string): bigint {
  if (!DECIMAL.test(value))
    throw new RangeError(
      `The ${name} must be nonnegative decimal text with at most ${String(DAML_DECIMAL_PLACES)} decimals`,
    );
  return decimalToUnits(value);
}

/**
 * `amount * numerator / denominator` rounded once to `decimals` places, as `Lib.Math.liquidityRatio` computes
 * it: payouts and share issuance round down, deposit costs round up. Throws on text that is not a nonnegative
 * decimal, a denominator of zero or a precision a token cannot have, and a `DecimalRangeError` on a result above the
 * largest Daml `Decimal`, where the pool aborts.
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
  const product = parseUnits('amount', amount) * parseUnits('numerator', numerator);
  const divisor = parseUnits('denominator', denominator);
  if (divisor === 0n) throw new RangeError('The denominator must be positive');
  const quotient = product / divisor;
  const step = 10n ** BigInt(DAML_DECIMAL_PLACES - decimals);
  const roundedDown = (quotient / step) * step;
  const discarded = roundedDown !== quotient || product % divisor !== 0n;
  return toDamlDecimal(rounding === 'up' && discarded ? roundedDown + step : roundedDown);
}

/** The basis points in one whole: a tolerance of `BASIS_POINTS` would accept nothing back. */
export const BASIS_POINTS = 10_000;

/** The highest tolerance a trader may sign for a deposit, withdrawal or swap: half the estimate. */
export const MAX_LIQUIDITY_BPS = 5_000;

/**
 * Whether a tolerance of a deposit, withdrawal or swap is a whole number of basis points up to
 * `MAX_LIQUIDITY_BPS`.
 */
export function isLiquidityBps(bps: number): boolean {
  return Number.isInteger(bps) && bps >= 0 && bps <= MAX_LIQUIDITY_BPS;
}

/**
 * The least a payout may settle at: `toleranceBps` below its estimate, rounded up to its token's precision so the
 * payout settles no further below the estimate than the tolerance.
 */
export function calculateMinimumPayout(amount: string, toleranceBps: number, decimals: number): string {
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps >= BASIS_POINTS)
    throw new RangeError(`A tolerance is a whole number of basis points below ${String(BASIS_POINTS)}`);
  return calculateLiquidityRatio(decimals, 'up', amount, String(BASIS_POINTS - toleranceBps), String(BASIS_POINTS));
}

/** The least each payout of the quote may settle at, as `calculateMinimumPayout` gives it. */
export function calculateMinimumPayouts(
  quote: Redemption,
  toleranceBps: number,
  { baseDecimals, quoteDecimals }: TokenPrecisions,
): Redemption {
  return {
    baseAmount: calculateMinimumPayout(quote.baseAmount, toleranceBps, baseDecimals),
    quoteAmount: calculateMinimumPayout(quote.quoteAmount, toleranceBps, quoteDecimals),
  };
}

/** What `lpAmount` redeems to from the reserves, each payout rounded down to its token's precision. */
export function calculateRedemption(
  reserves: Pick<PoolReserves, 'baseReserve' | 'quoteReserve' | 'lpTokenSupply'>,
  lpAmount: string,
  { baseDecimals, quoteDecimals }: TokenPrecisions,
): Redemption {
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

/** The base, quote and LP amounts that one settled deposit or withdrawal moves. */
export interface LiquidityAmounts extends Redemption {
  lpAmount: string;
}

/**
 * What a deposit with these budgets settles to at the reserves, as `Lib.Liquidity.depositAmounts`: the shares the
 * smaller budget affords, rounded down, and the base and quote those shares cost, each rounded up to its token's
 * precision.
 */
export function calculateDepositAmounts(
  reserves: Pick<PoolReserves, 'baseReserve' | 'quoteReserve' | 'lpTokenSupply'>,
  { maxBaseAmount, maxQuoteAmount }: { maxBaseAmount: string; maxQuoteAmount: string },
  { baseDecimals, quoteDecimals }: TokenPrecisions,
): LiquidityAmounts {
  const { baseReserve, quoteReserve, lpTokenSupply } = reserves;
  const sharesFor = (budget: string, reserve: string) =>
    calculateLiquidityRatio(DAML_DECIMAL_PLACES, 'down', budget, lpTokenSupply, reserve);
  const [baseShares, quoteShares] = [sharesFor(maxBaseAmount, baseReserve), sharesFor(maxQuoteAmount, quoteReserve)];
  const lpAmount = decimalToUnits(baseShares) < decimalToUnits(quoteShares) ? baseShares : quoteShares;
  return {
    baseAmount: calculateLiquidityRatio(baseDecimals, 'up', lpAmount, baseReserve, lpTokenSupply),
    quoteAmount: calculateLiquidityRatio(quoteDecimals, 'up', lpAmount, quoteReserve, lpTokenSupply),
    lpAmount,
  };
}
