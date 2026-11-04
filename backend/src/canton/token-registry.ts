import { Conflict } from '../platform/errors.js';
import type { RegistryContract, RegistryDisclosure, TokenSource } from '../tokens/registry-store.js';
import type { Token } from './contracts.js';
import { EMPTY_EXTRA_ARGS, type DisclosedContract } from './ledger.js';

/** Reads stored issuer factories and their disclosures. */
export interface TokenSources {
  source(admin: string): Promise<TokenSource | undefined>;
  disclosures(admin: string, factoryCid: string): Promise<RegistryDisclosure[]>;
  disclosureMetadata(admin: string, factoryCid: string): Promise<RegistryContract[]>;
}

/** A token-standard call target, its extra arguments and the contracts it discloses. */
export interface TokenOperation {
  readonly factoryCid: string;
  readonly extraArgs: typeof EMPTY_EXTRA_ARGS;
  readonly disclosures: readonly DisclosedContract[];
}

export const REGISTRY_UNAVAILABLE = 'TOKEN_REGISTRY_UNAVAILABLE';

/** One disclosure per contract; the same contract disclosed differently is an error. */
export function mergeDisclosures(disclosures: readonly DisclosedContract[]): DisclosedContract[] {
  const unique = new Map<string, DisclosedContract>();
  for (const disclosure of disclosures) {
    const existing = unique.get(disclosure.contractId);
    if (!existing) unique.set(disclosure.contractId, disclosure);
    else if (
      existing.templateId !== disclosure.templateId ||
      existing.createdEventBlob !== disclosure.createdEventBlob ||
      existing.synchronizerId !== disclosure.synchronizerId
    ) {
      throw new Error('Conflicting disclosures for the same contract');
    }
  }
  return [...unique.values()];
}

/** Requires the configured factory to match the factory approved by the pool. */
export function requireFactory(expected: string, operation: TokenOperation): TokenOperation {
  requireFactoryId(expected, operation.factoryCid);
  return operation;
}

function requireFactoryId(expected: string, actual: string): void {
  if (expected !== actual) {
    throw new Conflict('Token registry factory differs from the factory approved by the pool', 'TOKEN_FACTORY_CHANGED');
  }
}

/**
 * Resolves the issuer's configured allocation and settlement operations. A mismatch with the
 * token's approved factories raises TOKEN_FACTORY_CHANGED.
 */
export async function approvedOperations(
  registry: Pick<CantonTokenRegistry, 'inlineAllocation' | 'inlineSettlement'>,
  token: Token,
): Promise<{ allocation: TokenOperation; settlement: TokenOperation }> {
  const allocation = requireFactory(token.allocationFactory, await registry.inlineAllocation(token.instrument.admin));
  const settlement = requireFactory(token.settlementFactory, await registry.inlineSettlement(token.instrument.admin));
  return { allocation, settlement };
}

export async function lpOperations(registry: Pick<CantonTokenRegistry, 'registeredFactory'>, token: Token) {
  const allocation = await registry.registeredFactory(token.instrument.admin, token.allocationFactory);
  const settlement = await registry.registeredFactory(token.instrument.admin, token.settlementFactory);
  return { allocation, settlement };
}

function requireTemplate(templateId: string): void {
  const parts = templateId.split(':');
  if (parts.length !== 3 || parts.some((part) => part.trim() === '')) {
    throw new Error('Token registry contains an invalid template identifier');
  }
}

function requireMetadata(contracts: readonly RegistryContract[], admin: string): void {
  if (contracts.length === 0) {
    throw new Conflict(`Token registry factory disclosure is missing for ${admin}`, REGISTRY_UNAVAILABLE);
  }
  for (const contract of contracts) requireTemplate(contract.templateId);
}

function disclosure(contract: RegistryDisclosure): DisclosedContract {
  return {
    templateId: contract.templateId,
    contractId: contract.contractId,
    createdEventBlob: contract.createdEventBlob,
    synchronizerId: contract.synchronizerId,
  };
}

/** Resolves registered token factories and disclosures with empty choice context and metadata. */
export class CantonTokenRegistry {
  constructor(private readonly sources: TokenSources) {}

  /** Checks current factory registrations without fetching the blobs used only for submission. */
  async checkApproved(tokens: readonly Token[]): Promise<void> {
    const sources = new Map<string, Promise<TokenSource | undefined>>();
    const metadata = new Map<string, Promise<RegistryContract[]>>();
    for (const token of tokens) {
      const admin = token.instrument.admin;
      let source = sources.get(admin);
      if (!source) {
        source = this.sources.source(admin);
        sources.set(admin, source);
      }
      const configured = await source;
      if (!configured) throw new Conflict(`Token registry is not configured for ${admin}`, REGISTRY_UNAVAILABLE);
      for (const [expected, factoryCid] of [
        [token.allocationFactory, configured.allocationFactoryId],
        [token.settlementFactory, configured.settlementFactoryId],
      ] as const) {
        const key = JSON.stringify([configured.admin, factoryCid]);
        let contracts = metadata.get(key);
        if (!contracts) {
          contracts = this.sources.disclosureMetadata(configured.admin, factoryCid);
          metadata.set(key, contracts);
        }
        requireMetadata(await contracts, configured.admin);
        requireFactoryId(expected, factoryCid);
      }
    }
  }

  async checkRegistered(token: Token): Promise<void> {
    const admin = token.instrument.admin;
    for (const factoryCid of new Set([token.allocationFactory, token.settlementFactory])) {
      requireMetadata(await this.sources.disclosureMetadata(admin, factoryCid), admin);
    }
  }

  async registeredFactory(admin: string, factoryCid: string): Promise<TokenOperation> {
    const contracts = await this.sources.disclosures(admin, factoryCid);
    requireMetadata(contracts, admin);
    return { factoryCid, extraArgs: EMPTY_EXTRA_ARGS, disclosures: contracts.map(disclosure) };
  }

  inlineAllocation(admin: string): Promise<TokenOperation> {
    return this.operation(admin, 'allocationFactoryId');
  }

  inlineSettlement(admin: string): Promise<TokenOperation> {
    return this.operation(admin, 'settlementFactoryId');
  }

  async withdraw(admin: string, allocationCid: string): Promise<TokenOperation> {
    const allocation = await this.inlineAllocation(admin);
    return { factoryCid: allocationCid, extraArgs: EMPTY_EXTRA_ARGS, disclosures: allocation.disclosures };
  }

  private async operation(
    admin: string,
    factory: 'allocationFactoryId' | 'settlementFactoryId',
  ): Promise<TokenOperation> {
    const source = await this.sources.source(admin);
    if (!source) throw new Conflict(`Token registry is not configured for ${admin}`, REGISTRY_UNAVAILABLE);
    return this.registeredFactory(source.admin, source[factory]);
  }
}
