import { readFile } from 'node:fs/promises';
import { contractDarPath, onboardingDarPath, registryDarPath } from '../platform/config.js';
import { object, text, type Template } from './ledger.js';

async function manifest(path: string) {
  const value: unknown = JSON.parse(await readFile(path.replace(/\.dar$/, '.json'), 'utf8'));
  const record = object(value);
  return { root: text(record.main_package_id), packages: object(record.packages) };
}

async function loadPackages() {
  const [dex, registry, onboarding] = await Promise.all([manifest(contractDarPath), manifest(registryDarPath), manifest(onboardingDarPath)]);
  const all = { ...dex.packages, ...registry.packages, ...onboarding.packages };
  function template(name: string, module: string, entity: string): Template {
    const matches = Object.entries(all).filter(([, item]) => object(item).name === name);
    if (matches.length !== 1 || !matches[0]) throw new Error(`Expected one package named ${name} in the built DARs`);
    return { id: `${matches[0][0]}:${module}:${entity}`, query: `#${name}:${module}:${entity}` };
  }
  return {
    dexId: dex.root,
    registryId: registry.root,
    factory: template('canton-dex-ri', 'PoolFactory', 'PoolFactory'),
    proposal: template('canton-dex-ri', 'PoolFactory', 'PoolProposal'),
    delegation: template('canton-dex-ri', 'VenueDelegation', 'VenueDelegation'),
    pool: template('canton-dex-ri', 'Pool', 'Pool'),
    config: template('canton-dex-ri', 'Pool', 'PoolConfig'),
    access: template('canton-dex-ri', 'Pool', 'PoolAccess'),
    attestation: template('canton-dex-onboarding', 'KycAttestation', 'KycAttestation'),
    rules: template('openzeppelin-token-cip112-v1', 'OpenZeppelin.Token.Cip112.V1.Registry', 'TokenRules'),
    holding: template('openzeppelin-token-cip112-v1', 'OpenZeppelin.Token.Cip112.V1.Holding', 'TokenHolding'),
    transfer: template('openzeppelin-token-cip112-v1', 'OpenZeppelin.Token.Cip112.V1.Transfer', 'TokenTransferInstruction'),
    allocation: template('openzeppelin-token-cip112-v1', 'OpenZeppelin.Token.Cip112.V1.Allocation', 'TokenAllocation'),
    transferInterface: template('splice-api-token-transfer-instruction-v2', 'Splice.Api.Token.TransferInstructionV2', 'TransferInstruction'),
    allocationFactory: template('splice-api-token-allocation-instruction-v2', 'Splice.Api.Token.AllocationInstructionV2', 'AllocationFactory'),
    allocationInterface: template('splice-api-token-allocation-v2', 'Splice.Api.Token.AllocationV2', 'Allocation'),
  };
}

export type Packages = Awaited<ReturnType<typeof loadPackages>>;

let selected: Promise<Packages> | undefined;

/**
 * Loads exact package IDs from the configured DAR manifests and caches a successful
 * result for this process. Failed loads can be retried; new manifests require a restart.
 */
export function packages(): Promise<Packages> {
  return selected ??= loadPackages().catch((error: unknown) => {
    selected = undefined;
    throw error;
  });
}
