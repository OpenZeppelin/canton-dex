import { requireObject } from '../backend/src/canton/helpers.js';
import type { Contract } from '../backend/src/canton/ledger.js';

/** Seed reserves that open each pool near its market price: 100,000 per bitcoin and 4,000 per ounce of gold. */
const demoReserves = [
  { baseInstrumentId: 'dCBTC', baseAmount: '10', quoteAmount: '1000000' },
  { baseInstrumentId: 'deXAU', baseAmount: '250', quoteAmount: '1000000' },
];

/** The quote token of every demo pool. */
export const demoQuoteInstrumentId = 'cUSDC';

/** The LP instrument the pool factory issues for a pool. */
export const toLpSymbol = (poolId: string): `lp:${string}` => `lp:${poolId}`;

/** The registry account the pool factory opens for a pool's reserves. */
export const toPoolAccountId = (poolId: string): `pool:${string}` => `pool:${poolId}`;

export function createDemoPoolSpecs(prefix: string) {
  return demoReserves.map((reserves) => ({
    poolId: `${prefix}:${reserves.baseInstrumentId}-${demoQuoteInstrumentId}`,
    quoteInstrumentId: demoQuoteInstrumentId,
    ...reserves,
  }));
}

export function getSeededPoolCatalog(
  contracts: readonly Pick<Contract, 'templateId' | 'value' | 'contractId'>[],
  catalog: { pools: ReturnType<typeof createDemoPoolSpecs>; templateId: string; dvv: string; seedComplete: boolean },
) {
  const poolContracts = contracts.filter((contract) => contract.templateId === catalog.templateId);
  const poolIds: string[] = [];
  const missingPairs: string[] = [];
  for (const { poolId, baseInstrumentId, quoteInstrumentId } of catalog.pools) {
    const matches = poolContracts.filter(
      (pool) => requireObject(requireObject(pool.value.lpToken).instrument).id === toLpSymbol(poolId),
    );
    if (matches.length > 1) throw new Error(`Multiple demo pools match ${poolId}`);
    const [pool] = matches;
    if (!pool) {
      missingPairs.push(`${baseInstrumentId}/${quoteInstrumentId}`);
      continue;
    }
    const baseInstrument = requireObject(requireObject(pool.value.baseToken).instrument);
    const quoteInstrument = requireObject(requireObject(pool.value.quoteToken).instrument);
    if (
      baseInstrument.id !== baseInstrumentId ||
      quoteInstrument.id !== quoteInstrumentId ||
      baseInstrument.admin !== catalog.dvv ||
      quoteInstrument.admin !== catalog.dvv
    )
      throw new Error(`Demo pool ${poolId} has unexpected instruments`);
    poolIds.push(pool.contractId);
  }
  if (!poolIds.length) return { outcome: catalog.seedComplete ? 'retired' : 'unfunded', poolIds } as const;
  if (missingPairs.length) throw new Error(`Incomplete demo pool catalog. Missing: ${missingPairs.join(', ')}`);
  return { outcome: 'funded', poolIds } as const;
}
