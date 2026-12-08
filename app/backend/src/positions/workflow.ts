import {
  DAML_DECIMAL_PLACES,
  decimalToUnits,
  calculateLiquidityRatio,
  calculateRedemption,
  unitsToDecimal,
  type PoolSummary,
  type Position,
} from '@canton-dex/shared';
import { listBalances, type FaucetServices } from '../faucet/workflow.js';
import type { Caller } from '../iam/authentication.js';
import type { TraderPools } from '../venue/pools.js';

export type PositionServices = FaucetServices & { readonly listTraderPools: TraderPools };

/** Identifies a pool's LP instrument: its admin and symbol. */
function getLpInstrumentKey({ lpAdmin, lpSymbol }: Pick<PoolSummary, 'lpAdmin' | 'lpSymbol'>): string {
  return JSON.stringify([lpAdmin, lpSymbol]);
}

/**
 * The trader's LP tokens in each pool they hold some of, with the share of the pool and what they redeem to at
 * the current reserves. The holdings are read as the faucet reads balances, so the trader needs a verified party.
 * A pool whose state is unavailable has no position until it is.
 */
export async function listPositions(services: PositionServices, trader: Caller): Promise<Position[]> {
  const [pools, balances] = await Promise.all([services.listTraderPools(trader), listBalances(services, trader)]);
  // The ledger lets two pools share one LP instrument. Its balance then belongs to neither alone, so neither lists it.
  const poolsByLpInstrument = Map.groupBy(pools, getLpInstrumentKey);
  return pools.flatMap((pool) => {
    const { poolId, lpSymbol, lpAdmin, reserves, baseDecimals, quoteDecimals } = pool;
    if (poolsByLpInstrument.get(getLpInstrumentKey(pool))?.length !== 1) return [];
    const lp = balances.find((balance) => balance.instrumentId === lpSymbol && balance.admin === lpAdmin);
    if (!lp || !reserves) return [];
    const lpUnits = decimalToUnits(lp.available) + decimalToUnits(lp.locked);
    if (lpUnits === 0n) return [];
    const lpAmount = unitsToDecimal(lpUnits);
    return [
      {
        poolId,
        lpAvailable: lp.available,
        lpLocked: lp.locked,
        share: calculateLiquidityRatio(DAML_DECIMAL_PLACES, 'down', lpAmount, '1', reserves.lpTokenSupply),
        redemption: calculateRedemption(reserves, lpAmount, { baseDecimals, quoteDecimals }),
      },
    ];
  });
}
