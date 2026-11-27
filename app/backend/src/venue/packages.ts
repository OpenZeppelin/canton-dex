import { cachedLoad, namedPackage, readDarManifest } from '../canton/dar.js';
import { contractDarPath } from '../platform/config.js';

const DEX_PACKAGE = 'canton-dex-ri';

/** Checks that the DEX is the DAR's main package and uses its package ID to build the template IDs. */
async function loadPackages() {
  const manifest = await readDarManifest(contractDarPath);
  const dex = namedPackage(manifest, DEX_PACKAGE);
  if (dex.id !== manifest.main_package_id)
    throw new Error(`Expected ${DEX_PACKAGE} to be the main package of the DEX DAR`);
  return {
    dexId: dex.id,
    delegation: dex.template('VenueDelegation:VenueDelegation'),
    pool: dex.template('Pool:Pool'),
    config: dex.template('Pool:PoolConfig'),
    access: dex.template('Pool:PoolAccess'),
  };
}

/** The main DEX package ID and the templates used to look up pools and issue pool access. */
export type Packages = Awaited<ReturnType<typeof loadPackages>>;

/** Returns the cached DEX templates. If the manifest lookup fails, the next call tries again. */
export const packages = cachedLoad(loadPackages);
