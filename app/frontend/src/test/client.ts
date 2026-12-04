import type { DexClient, PoolSummary } from '@canton-dex/client';
import { vi } from 'vitest';

export function poolForTest(poolId: string, baseSymbol: string, spotPrice: string | null = null): PoolSummary {
  return { poolId, name: `${baseSymbol}/cUSDC`, baseSymbol, quoteSymbol: 'cUSDC', hasPoolAccess: true, spotPrice };
}

export const reviewablePools = [poolForTest('p1', 'dCBTC'), poolForTest('p2', 'deXAU')];

export function clientForTest() {
  const unexpected = new Error('Set a response for this DEX client method in the test');
  return {
    me: vi.fn<DexClient['me']>().mockRejectedValue(unexpected),
    onboarding: {
      mine: vi.fn<DexClient['onboarding']['mine']>().mockRejectedValue(unexpected),
      ensureWalletUser: vi.fn<DexClient['onboarding']['ensureWalletUser']>().mockRejectedValue(unexpected),
      submitApplication: vi.fn<DexClient['onboarding']['submitApplication']>().mockRejectedValue(unexpected),
      get: vi.fn<DexClient['onboarding']['get']>().mockRejectedValue(unexpected),
      prepareParty: vi.fn<DexClient['onboarding']['prepareParty']>().mockRejectedValue(unexpected),
      confirmParty: vi.fn<DexClient['onboarding']['confirmParty']>().mockRejectedValue(unexpected),
      challengeParty: vi.fn<DexClient['onboarding']['challengeParty']>().mockRejectedValue(unexpected),
      confirmPartyProof: vi.fn<DexClient['onboarding']['confirmPartyProof']>().mockRejectedValue(unexpected),
      discardPartyChallenge: vi.fn<DexClient['onboarding']['discardPartyChallenge']>().mockRejectedValue(unexpected),
      issue: vi.fn<DexClient['onboarding']['issue']>().mockRejectedValue(unexpected),
    },
    pools: { list: vi.fn<DexClient['pools']['list']>().mockRejectedValue(unexpected) },
    depositRequests: {
      record: vi.fn<DexClient['depositRequests']['record']>().mockRejectedValue(unexpected),
      list: vi.fn<DexClient['depositRequests']['list']>().mockRejectedValue(unexpected),
    },
    admin: {
      listOnboardings: vi.fn<DexClient['admin']['listOnboardings']>().mockRejectedValue(unexpected),
      reviewOnboarding: vi.fn<DexClient['admin']['reviewOnboarding']>().mockRejectedValue(unexpected),
    },
  } satisfies DexClient;
}
