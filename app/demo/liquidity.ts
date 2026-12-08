import type { Ledger } from '../backend/src/canton/ledger.js';
import { requireObject, requireText } from '../backend/src/canton/helpers.js';
import { loadFaucetPackages } from '../backend/src/faucet/packages.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { listVenueContracts, operatorLedger } from '../backend/src/venue/pools.js';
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

/** Grants the seeder the right to act as the parties for the duration of `run`, then revokes it. */
export type WithSeederRights = (parties: string[], run: () => Promise<void>) => Promise<void>;

/**
 * Gives the trader a settled deposit in each pool it holds no LP in, through the real contracts. The pools
 * are checked as the DVV first, so a venue that is already seeded grants no rights and runs no script; for
 * the others, the seeder acts as the DVV, the operator and the trader only while the script runs.
 *
 * TEMPORARY(deposit flow): delete with `Liquidity.daml` once traders can deposit through the DEX.
 */
export async function provideLiquidity(
  seeder: Ledger,
  withSeederRights: WithSeederRights,
  input: LiquidityInput,
): Promise<void> {
  const poolCids = await listUnseededPools(input);
  if (!poolCids.length) {
    console.log(`Preserved the positions of ${input.trader} in every demo pool`);
    return;
  }
  let positions: Position[] = [];
  await withSeederRights([input.dvv, input.operator, input.trader], async () => {
    positions = await runScript<Position[]>(seeder, 'Liquidity:provideLiquidity', { ...input, poolCids });
  });
  for (const { poolCid, lpAmount, seeded } of positions) {
    console.log(`${seeded ? 'Seeded' : 'Preserved'} a position of ${lpAmount} LP in pool ${poolCid}`);
  }
}

/** The pools among the input's in which the trader holds no LP of the DVV's registry, read as the DVV. */
async function listUnseededPools({ dvv, trader, poolCids }: LiquidityInput): Promise<string[]> {
  const [dex, faucet] = await Promise.all([loadPackages(), loadFaucetPackages()]);
  if (!faucet) throw new Error('The demo needs the faucet DAR to read the registry holdings');
  const [pools, holdings] = await Promise.all([
    listVenueContracts(dvv, [dex.pool]),
    operatorLedger.listContracts(dvv, [faucet.holding]),
  ]);
  const held = new Set(
    holdings.flatMap(({ value }) => {
      const holding = requireObject(value.holding);
      const instrument = requireObject(holding.instrumentId);
      const owned = requireObject(holding.account).owner === trader && instrument.admin === dvv;
      return owned ? [requireText(instrument.id)] : [];
    }),
  );
  const lpInstrumentOf = (pool: Record<string, unknown>) =>
    requireText(requireObject(requireObject(pool.lpToken).instrument).id);
  return pools
    .filter(({ contractId, value }) => poolCids.includes(contractId) && !held.has(lpInstrumentOf(value)))
    .map(({ contractId }) => contractId);
}
