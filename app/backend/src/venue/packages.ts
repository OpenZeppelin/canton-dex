import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cachedLoad, packageById, readDarManifest } from '../canton/dar.js';
import { requireObject, requireText } from '../canton/ledger.js';
import { contractDarPath } from '../platform/config.js';

async function loadPackages() {
  const manifest = await readDarManifest(contractDarPath);
  const dex = packageById(manifest, manifest.main_package_id);
  return {
    dexId: dex.id,
    delegation: dex.template('VenueDelegation:VenueDelegation'),
    pool: dex.template('Pool:Pool'),
    config: dex.template('Pool:PoolConfig'),
    state: dex.template('Pool:PoolState'),
    access: dex.template('Pool:PoolAccess'),
  };
}

/** The main DEX package ID and the templates used to look up pools and issue pool access. */
export type Packages = Awaited<ReturnType<typeof loadPackages>>;

/** Returns the cached DEX templates. If the manifest lookup fails, the next call tries again. */
export const packages = cachedLoad(loadPackages);

/** Reads the factory template IDs supplied by registry admins for the venue's listed pools. */
export function registryFactoryPackages(): Map<string, string> {
  const disclosures: unknown = JSON.parse(process.env.DEX_REGISTRY_FACTORY_DISCLOSURES || '[]');
  if (!Array.isArray(disclosures)) throw new Error('Expected a JSON array of registry factory disclosures');
  const packages = new Map<string, string>();
  for (const disclosure of disclosures as unknown[]) {
    const { contractId, templateId } = requireObject(disclosure);
    const id = requireText(contractId);
    const match = /^([0-9a-f]{64}):[^:]+:[^:]+$/.exec(requireText(templateId));
    const packageId = match?.[1];
    if (!packageId) throw new Error(`Expected a concrete template ID for registry factory ${id}`);
    const prior = packages.get(id);
    if (prior && prior !== packageId) throw new Error(`Conflicting packages for registry factory ${id}`);
    packages.set(id, packageId);
  }
  return packages;
}

/** Lists the package IDs in the deployed DARs for the given main package IDs. */
export async function deployedDarPackages(mainPackageIds: readonly string[]): Promise<string[]> {
  const directory = dirname(contractDarPath);
  const files = new Set(await readdir(directory));
  const dars = [...files].filter((file) => file.endsWith('.dar') && files.has(file.replace(/\.dar$/, '.json')));
  const manifests = await Promise.all(dars.map((file) => readDarManifest(join(directory, file))));
  const required = new Set<string>();
  for (const packageId of mainPackageIds) {
    const [matching, ...duplicates] = manifests.filter(({ main_package_id }) => main_package_id === packageId);
    if (!matching || duplicates.length)
      throw new Error(`Expected one deployed DAR manifest with main package ${packageId}`);
    for (const id of Object.keys(matching.packages)) required.add(id);
  }
  return [...required];
}
