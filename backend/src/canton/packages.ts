/** Daml names and the package identities generated from the compiled DARs. */
import {
  ALLOCATION_PACKAGE_ID,
  ALLOCATION_INSTRUCTION_PACKAGE_ID,
  DEX_PACKAGE_ID,
  FAUCET_PACKAGE_ID,
  HOLDING_PACKAGE_ID,
  TOKEN_PACKAGE_ID,
} from './package-ids.generated.js';

export { DEX_PACKAGE_ID, FAUCET_PACKAGE_ID, TOKEN_PACKAGE_ID };

export interface DamlName {
  readonly packageName: string;
  readonly packageId: string;
  readonly module: string;
  readonly entity: string;
}

const dex = (module: string, entity: string): DamlName => ({
  packageName: 'canton-dex-ri',
  packageId: DEX_PACKAGE_ID,
  module,
  entity,
});
const token = (module: string, entity: string): DamlName => ({
  packageName: 'openzeppelin-token-cip112-v1',
  packageId: TOKEN_PACKAGE_ID,
  module: `OpenZeppelin.Token.Cip112.V1.${module}`,
  entity,
});
const faucet = (entity: string): DamlName => ({
  packageName: 'canton-dex-test-faucet',
  packageId: FAUCET_PACKAGE_ID,
  module: 'TestTokenFaucet.Faucet',
  entity,
});

export const Pool = dex('Pool', 'Pool');
export const PoolConfig = dex('Pool', 'PoolConfig');
export const PoolState = dex('Pool', 'PoolState');
export const KycAttestation = dex('KycAttestation', 'KycAttestation');
export const PoolAccess = dex('PoolAccess', 'PoolAccess');
export const PoolFactory = dex('PoolFactory', 'PoolFactory');
export const PoolProposal = dex('PoolFactory', 'PoolProposal');
export const VenueDelegation = dex('VenueDelegation', 'VenueDelegation');
export const VenueDelegationProposal = dex('VenueDelegation', 'VenueDelegationProposal');
export const SwapReceipt = dex('Pool', 'SwapReceipt');
export const LiquidityReceipt = dex('Pool', 'LiquidityReceipt');
export const TokenRules = token('Registry', 'TokenRules');
export const TokenHolding = token('Holding', 'TokenHolding');
export const TestTokenFaucet = faucet('TestTokenFaucet');
export const TestTokenGrant = faucet('TestTokenGrant');
export const TestTokenReceipt = faucet('TestTokenReceipt');
export const HoldingInterface: DamlName = {
  packageName: 'splice-api-token-holding-v2',
  packageId: HOLDING_PACKAGE_ID,
  module: 'Splice.Api.Token.HoldingV2',
  entity: 'Holding',
};
export const AllocationInterface: DamlName = {
  packageName: 'splice-api-token-allocation-v2',
  packageId: ALLOCATION_PACKAGE_ID,
  module: 'Splice.Api.Token.AllocationV2',
  entity: 'Allocation',
};
export const AllocationFactoryInterface: DamlName = {
  packageName: 'splice-api-token-allocation-instruction-v2',
  packageId: ALLOCATION_INSTRUCTION_PACKAGE_ID,
  module: 'Splice.Api.Token.AllocationInstructionV2',
  entity: 'AllocationFactory',
};
export const SettlementFactoryInterface: DamlName = {
  packageName: 'splice-api-token-allocation-v2',
  packageId: ALLOCATION_PACKAGE_ID,
  module: 'Splice.Api.Token.AllocationV2',
  entity: 'SettlementFactory',
};

/** The package-name reference that filters and commands use, for example `#canton-dex-ri:Pool:Pool`. */
export function byName(name: DamlName): string {
  return `#${name.packageName}:${name.module}:${name.entity}`;
}

/** The package-id form that the participant writes in events and interface views. */
export function byPackageId(name: DamlName): string {
  return `${name.packageId}:${name.module}:${name.entity}`;
}

function parts(identifier: string): [string, string, string] {
  const [packageRef, module, entity, ...rest] = identifier.split(':');
  if (packageRef === undefined || module === undefined || entity === undefined || rest.length > 0) {
    throw new Error(`Unexpected Daml identifier ${identifier}`);
  }
  return [packageRef, module, entity];
}

export function packageOf(identifier: string): string {
  return parts(identifier)[0];
}

/** Matches the module and entity names, ignoring the package reference. */
export function sameEntity(identifier: string, name: DamlName): boolean {
  const [, module, entity] = parts(identifier);
  return module === name.module && entity === name.entity;
}

/** Matches the exact package id, module and entity from the built DAR. */
export function isExactly(identifier: string, name: DamlName): boolean {
  return identifier === byPackageId(name);
}

/** Matches a template across upgrades using the package name supplied by the participant. */
export function isPackageEvent(
  event: { templateId: string; packageName?: string | undefined },
  name: DamlName,
): boolean {
  return event.packageName === undefined
    ? isExactly(event.templateId, name)
    : event.packageName === name.packageName && sameEntity(event.templateId, name);
}
