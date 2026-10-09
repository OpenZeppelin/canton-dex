import { Conflict } from '../platform/errors.js';
import type { RegistryDisclosure, TokenSource } from '../tokens/registry-store.js';
import type { Token } from './contracts.js';
import { EMPTY_EXTRA_ARGS, type DisclosedContract } from './ledger.js';

/** Reads stored issuer factories and their disclosures. */
export interface TokenSources {
  source(admin: string): Promise<TokenSource | undefined>;
  disclosures(admin: string, factoryCid: string): Promise<RegistryDisclosure[]>;
}

/** A token-standard call target, its extra arguments and the contracts it discloses. */
export interface TokenOperation {
  readonly factoryCid: string;
  readonly extraArgs: typeof EMPTY_EXTRA_ARGS;
  readonly disclosures: readonly DisclosedContract[];
}

const REGISTRY_UNAVAILABLE = 'TOKEN_REGISTRY_UNAVAILABLE';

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
  if (expected !== operation.factoryCid) {
    throw new Conflict('Token registry factory differs from the factory approved by the pool', 'TOKEN_FACTORY_CHANGED');
  }
  return operation;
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

function disclosure(contract: RegistryDisclosure): DisclosedContract {
  const parts = contract.templateId.split(':');
  if (parts.length !== 3 || parts.some((part) => part.trim() === '')) {
    throw new Error('Token registry contains an invalid template identifier');
  }
  return {
    templateId: contract.templateId,
    contractId: contract.contractId,
    createdEventBlob: contract.createdEventBlob,
    synchronizerId: contract.synchronizerId,
  };
}

/** Resolves configured issuer factories and disclosures with empty choice context and metadata. */
export class CantonTokenRegistry {
  constructor(private readonly sources: TokenSources) {}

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
    const factoryCid = source[factory];
    const contracts = await this.sources.disclosures(source.admin, factoryCid);
    if (contracts.length === 0) {
      throw new Conflict(`Token registry factory disclosure is missing for ${source.admin}`, REGISTRY_UNAVAILABLE);
    }
    return { factoryCid, extraArgs: EMPTY_EXTRA_ARGS, disclosures: contracts.map(disclosure) };
  }
}
