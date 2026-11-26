import { readFile } from 'node:fs/promises';
import { contractDarPath } from '../platform/config.js';
import { object, text, type Template } from './ledger.js';

async function loadPackages() {
  const manifest = object(JSON.parse(await readFile(contractDarPath.replace(/\.dar$/, '.json'), 'utf8')));
  const dexId = text(manifest.main_package_id);
  const name = 'canton-dex-ri';
  const matches = Object.entries(object(manifest.packages)).filter(([, item]) => object(item).name === name);
  if (matches.length !== 1 || matches[0]?.[0] !== dexId) {
    throw new Error(`Expected ${name} to be the unique main package in the configured DEX DAR`);
  }
  const template = (qualifiedName: string): Template => ({ id: `${dexId}:${qualifiedName}`, query: `#${name}:${qualifiedName}` });
  return {
    dexId,
    delegation: template('VenueDelegation:VenueDelegation'),
    pool: template('Pool:Pool'),
    config: template('Pool:PoolConfig'),
    access: template('Pool:PoolAccess'),
    attestation: template('KycAttestation:KycAttestation'),
  };
}

export type Packages = Awaited<ReturnType<typeof loadPackages>>;

let selected: Promise<Packages> | undefined;

/**
 * Resolves onboarding templates from the DEX DAR manifest. A successful lookup
 * is cached until restart. A failed lookup can be retried.
 */
export function packages(): Promise<Packages> {
  return selected ??= loadPackages().catch((error: unknown) => {
    selected = undefined;
    throw error;
  });
}
