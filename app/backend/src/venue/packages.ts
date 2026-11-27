import { readFile } from 'node:fs/promises';
import { contractDarPath, faucetDarPath } from '../platform/config.js';
import type { Template } from '../canton/ledger.js';

const DEX_PACKAGE = 'canton-dex-ri';

/** The manifest that the contracts build writes next to the DAR. */
interface DarManifest {
  main_package_id: string;
  packages: Record<string, { name: string }>;
}

async function readManifest(darPath: string) {
  return JSON.parse(await readFile(darPath.replace(/\.dar$/, '.json'), 'utf8')) as DarManifest;
}

/** Resolves templates of the DAR's only package with this name, pinned to its package ID. */
function namedPackage(manifest: DarManifest, name: string) {
  const [named, ...duplicates] = Object.keys(manifest.packages).filter((id) => manifest.packages[id]?.name === name);
  if (!named || duplicates.length) throw new Error(`Expected one ${name} package in the configured DAR`);
  return {
    id: named,
    template: (qualifiedName: string): Template => ({
      id: `${named}:${qualifiedName}`,
      query: `#${name}:${qualifiedName}`,
    }),
  };
}

/** Checks that the DEX is the DAR's main package and uses its package ID to build the template IDs. */
async function loadPackages() {
  const manifest = await readManifest(contractDarPath);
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

async function loadFaucetPackages() {
  if (!faucetDarPath) return null;
  const manifest = await readManifest(faucetDarPath);
  const faucet = namedPackage(manifest, 'canton-dex-test-faucet');
  return {
    faucet: faucet.template('TestTokenFaucet:TestTokenFaucet'),
    grant: faucet.template('TestTokenFaucet:TestTokenGrant'),
    receipt: faucet.template('TestTokenFaucet:TestTokenReceipt'),
    rules: namedPackage(manifest, 'openzeppelin-token-cip112-v1').template(
      'OpenZeppelin.Token.Cip112.V1.Registry:TokenRules',
    ),
  };
}

/** The main DEX package ID and the templates used to look up pools and issue pool access. */
export type Packages = Awaited<ReturnType<typeof loadPackages>>;
export type FaucetPackages = NonNullable<Awaited<ReturnType<typeof loadFaucetPackages>>>;

/** A successful load is cached until restart. If it fails, the next call tries again. */
function cached<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | undefined;
  return () =>
    (loading ??= load().catch((error: unknown) => {
      loading = undefined;
      throw error;
    }));
}

/** Returns the cached DEX templates. */
export const packages = cached(loadPackages);
/** Returns the cached test-token faucet and registry templates. Null when no faucet DAR is configured. */
export const faucetPackages = cached(loadFaucetPackages);
