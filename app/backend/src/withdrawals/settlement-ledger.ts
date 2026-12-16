import {
  calculateRedemption,
  decimalToUnits,
  isAtLeastMinimum,
  toWithdrawalTerms,
  type WithdrawalTerms,
} from '@canton-dex/shared';
import { toSettledPoolLiquidity } from '../liquidity-requests/helpers.js';
import { createSettlementLedger } from '../liquidity-requests/settlement-ledger.js';
import type { DryRunOutcome } from '../settlements/dry-run.js';
import type { PoolLiquidity } from '../venue/pools.js';
import { parseWithdrawalSettlementId } from './withdrawal-ledger.js';

export const SETTLE_WITHDRAWALS_CHOICE = 'VenueDelegation_SettleWithdrawals';

/**
 * The checks of `settleWithdrawalRequest` in `Pool.daml` that depend on the pool state: the LP amount within the
 * circulating supply, then each payout positive and at least its signed minimum.
 */
export function dryRunWithdrawal(pool: PoolLiquidity, terms: WithdrawalTerms): DryRunOutcome<PoolLiquidity> {
  const circulatingSupply = decimalToUnits(pool.lpTokenSupply) - decimalToUnits(pool.lockedSupply);
  if (decimalToUnits(terms.lpAmount) > circulatingSupply) return { outcome: 'skipped', reason: 'ExceedsSupply' };
  const payouts = calculateRedemption(pool, terms.lpAmount, pool);
  if (
    !isAtLeastMinimum(payouts.baseAmount, terms.minBaseOut) ||
    !isAtLeastMinimum(payouts.quoteAmount, terms.minQuoteOut)
  )
    return { outcome: 'skipped', reason: 'BelowMinPayout' };
  return {
    outcome: 'settled',
    state: toSettledPoolLiquidity(pool, { ...payouts, lpAmount: terms.lpAmount }, 'withdrawal'),
  };
}

export const withdrawalSettlementLedger = createSettlementLedger({
  choice: SETTLE_WITHDRAWALS_CHOICE,
  toTerms: toWithdrawalTerms,
  parseSettlementId: parseWithdrawalSettlementId,
  dryRunRequest: dryRunWithdrawal,
});
