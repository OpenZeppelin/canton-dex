import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ALLOCATION_INTERFACE_ID,
  POOL_STATE_TEMPLATE,
  POOL_TEMPLATES,
  VENUE_DELEGATION_TEMPLATE,
} from '@canton-dex/shared';
import { getPackageById, loadDarManifest, requireNamedPackage } from '../canton/dar.js';

import { contractDarPath } from '../platform/config.js';
import { createCachedLoader, requireObject, requireText } from '../canton/helpers.js';

async function loadPackagesUncached() {
  const manifest = await loadDarManifest(contractDarPath);
  const dex = getPackageById(manifest, manifest.main_package_id);
  const [name, ...qualifiedName] = ALLOCATION_INTERFACE_ID.slice(1).split(':');
  const allocation = requireNamedPackage(manifest, requireText(name)).getTemplate(qualifiedName.join(':'));
  return {
    allocation,
    dexId: dex.id,
    delegation: dex.getTemplate(VENUE_DELEGATION_TEMPLATE),
    pool: dex.getTemplate(POOL_TEMPLATES.pool),
    config: dex.getTemplate(POOL_TEMPLATES.config),
    state: dex.getTemplate(POOL_STATE_TEMPLATE),
    access: dex.getTemplate(POOL_TEMPLATES.access),
  };
}

/** The main DEX package ID and the templates used to look up pools and issue pool access. */
export type Packages = Awaited<ReturnType<typeof loadPackagesUncached>>;

/** Returns the cached DEX templates. If the manifest lookup fails, the next call tries again. */
export const loadPackages = createCachedLoader(loadPackagesUncached);

/** Reads the factory template IDs supplied by registry admins for the venue's listed pools. */
export function getRegistryFactoryPackages(): Map<string, string> {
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
export async function listDeployedDarPackages(mainPackageIds: readonly string[]): Promise<string[]> {
  const directory = dirname(contractDarPath);
  const files = new Set(await readdir(directory));
  const dars = [...files].filter((file) => file.endsWith('.dar') && files.has(file.replace(/\.dar$/, '.json')));
  const manifests = await Promise.all(dars.map((file) => loadDarManifest(join(directory, file))));
  const required = new Set<string>();
  for (const packageId of mainPackageIds) {
    const [matching, ...duplicates] = manifests.filter(({ main_package_id }) => main_package_id === packageId);
    if (!matching || duplicates.length)
      throw new Error(`Expected one deployed DAR manifest with main package ${packageId}`);
    for (const id of Object.keys(matching.packages)) required.add(id);
  }
  return [...required];
}
