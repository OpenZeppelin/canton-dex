import type { Ledger } from '../backend/src/canton/ledger.js';
import { runScript } from './script-runner.js';

/** The venue parties, the trader to fund and the pools to deposit in, as `Liquidity:provideLiquidity` reads them. */
export interface LiquidityInput {
  operator: string;
  dvv: string;
  trader: string;
  poolCids: string[];
}

interface Position {
  poolCid: string;
  lpAmount: string;
  seeded: boolean;
}

/**
 * Gives the trader a settled deposit in each pool it holds no LP in, through the real contracts.
 * The seeder submits for the DVV, the operator and the trader, with rights the caller grants and revokes.
 *
 * TEMPORARY(deposit flow): delete with `Liquidity.daml` once traders can deposit through the DEX.
 */
export async function provideLiquidity(
  seeder: Ledger,
  grantSeederRights: (parties: string[]) => Promise<void>,
  input: LiquidityInput,
): Promise<void> {
  await grantSeederRights([input.dvv, input.operator, input.trader]);
  const positions = await runScript<Position[]>(seeder, 'Liquidity:provideLiquidity', input);
  for (const { poolCid, lpAmount, seeded } of positions) {
    console.log(`${seeded ? 'Seeded' : 'Preserved'} a position of ${lpAmount} LP in pool ${poolCid}`);
  }
}
