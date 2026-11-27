import { readFile } from 'node:fs/promises';
import { contractDarPath } from '../platform/config.js';
import type { Template } from '../canton/ledger.js';

const DEX_PACKAGE = 'canton-dex-ri';

/** The manifest that the contracts build writes next to the DAR. */
interface DarManifest {
  main_package_id: string;
  packages: Record<string, { name: string }>;
}

/** Checks that the DEX is the DAR's main package and uses its package ID to build the template IDs. */
async function loadPackages() {
  const manifest = JSON.parse(await readFile(contractDarPath.replace(/\.dar$/, '.json'), 'utf8')) as DarManifest;
  const dexId = manifest.main_package_id;
  const [named, ...duplicates] = Object.entries(manifest.packages).filter(([, { name }]) => name === DEX_PACKAGE);
  if (named?.[0] !== dexId || duplicates.length) {
    throw new Error(`Expected ${DEX_PACKAGE} to be the unique main package in the configured DEX DAR`);
  }
  const template = (qualifiedName: string): Template => ({
    id: `${dexId}:${qualifiedName}`,
    query: `#${DEX_PACKAGE}:${qualifiedName}`,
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
