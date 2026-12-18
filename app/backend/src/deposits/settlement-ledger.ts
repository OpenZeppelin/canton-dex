import {
  calculateDepositAmounts,
  calculateLiquidityRatio,
  DAML_DECIMAL_PLACES,
  decimalToUnits,
  isAtLeastMinimum,
  toDepositTerms,
  type DepositTerms,
  type Rounding,
} from '@canton-dex/shared';
import { toSettledPoolLiquidity } from '../liquidity-requests/helpers.js';
import { createSettlementLedger } from '../liquidity-requests/settlement-ledger.js';
import type { DryRunOutcome } from '../settlements/dry-run.js';
import type { PoolLiquidity } from '../venue/pools.js';
import { parseDepositSettlementId } from './deposit-ledger.js';

export const SETTLE_DEPOSITS_CHOICE = 'VenueDelegation_SettleDeposits';

/**
 * The checks of `settleDepositRequest` in `Pool.daml` that depend on the pool state: the shares the deposit's budgets
 * afford reach the signed minimum, then the pool ratio lies within the signed band. Throws a `DecimalRangeError` where
 * the pool's arithmetic aborts: a budget's share count, a band limit or the next pool state above the largest `Decimal`.
 */
export function dryRunDeposit(pool: PoolLiquidity, terms: DepositTerms): DryRunOutcome<PoolLiquidity> {
  const amounts = calculateDepositAmounts(pool, terms, pool);
  if (!isAtLeastMinimum(amounts.lpAmount, terms.minLpOut)) return { outcome: 'skipped', reason: 'BelowMinLpOut' };
  const quoteAt = (ratio: string, rounding: Rounding) =>
    decimalToUnits(calculateLiquidityRatio(DAML_DECIMAL_PLACES, rounding, pool.baseReserve, ratio, '1'));
  const quoteReserve = decimalToUnits(pool.quoteReserve);
  if (quoteReserve < quoteAt(terms.minRatio, 'up') || quoteReserve > quoteAt(terms.maxRatio, 'down'))
    return { outcome: 'skipped', reason: 'RatioOutOfBand' };
  return { outcome: 'settled', state: toSettledPoolLiquidity(pool, amounts, 'deposit') };
}

export const depositSettlementLedger = createSettlementLedger({
  choice: SETTLE_DEPOSITS_CHOICE,
  toTerms: toDepositTerms,
  parseSettlementId: parseDepositSettlementId,
  dryRunRequest: dryRunDeposit,
});
