import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { requireObject, requireText, type Template } from '../canton/ledger.js';
import { contractDarPath } from '../platform/config.js';

async function readManifest(path: string) {
  const manifest = requireObject(JSON.parse(await readFile(path, 'utf8')));
  const main = requireText(manifest.main_package_id);
  const packages = requireObject(manifest.packages);
  if (!Object.hasOwn(packages, main)) throw new Error(`DAR manifest ${path} does not list its main package`);
  return { main, packages };
}

async function loadPackages() {
  const { main: dexId, packages } = await readManifest(contractDarPath.replace(/\.dar$/, '.json'));
  const dexName = requireText(requireObject(packages[dexId]).name);
  const template = (qualifiedName: string): Template => ({
    id: `${dexId}:${qualifiedName}`,
    query: `#${dexName}:${qualifiedName}`,
  });
  return {
    dexId,
    delegation: template('VenueDelegation:VenueDelegation'),
    pool: template('Pool:Pool'),
    config: template('Pool:PoolConfig'),
    access: template('Pool:PoolAccess'),
  };
}

/** The main DEX package ID and the templates used to look up pools and issue pool access. */
export type Packages = Awaited<ReturnType<typeof loadPackages>>;

let cached: Promise<Packages> | undefined;

/** Returns the cached DEX templates. If the manifest lookup fails, the next call tries again. */
export function packages(): Promise<Packages> {
  return (cached ??= loadPackages().catch((error: unknown) => {
    cached = undefined;
    throw error;
  }));
}

/** Lists the package IDs in the deployed DARs for the given main package IDs. */
export async function deployedDarPackages(mainPackageIds: readonly string[]): Promise<string[]> {
  const directory = dirname(contractDarPath);
  const files = new Set(await readdir(directory));
  const sidecars = [...files].filter((file) => file.endsWith('.json') && files.has(file.replace(/\.json$/, '.dar')));
  const manifests = await Promise.all(sidecars.map((file) => readManifest(join(directory, file))));
  const required = new Set<string>();
  for (const packageId of mainPackageIds) {
    const [matching, ...duplicates] = manifests.filter(({ main }) => main === packageId);
    if (!matching || duplicates.length)
      throw new Error(`Expected one deployed DAR manifest with main package ${packageId}`);
    for (const id of Object.keys(matching.packages)) required.add(id);
  }
  return [...required];
}
