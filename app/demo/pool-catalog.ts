import { requireObject } from '../backend/src/canton/helpers.js';
import type { Contract } from '../backend/src/canton/ledger.js';

export function createDemoPoolSpecs(prefix: string, quoteInstrumentId: string) {
  return ['dCBTC', 'deXAU'].map((baseInstrumentId) => ({
    poolId: `${prefix}:${baseInstrumentId}-${quoteInstrumentId}`,
    baseInstrumentId,
    quoteInstrumentId,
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
      (pool) => requireObject(requireObject(pool.value.lpToken).instrument).id === `lp:${poolId}`,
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
