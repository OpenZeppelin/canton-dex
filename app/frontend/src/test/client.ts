import type { DexClient } from '@canton-dex/client';
import { vi } from 'vitest';

export function clientForTest() {
  const unexpected = new Error('Set a response for this DEX client method in the test');
  return {
    me: vi.fn<DexClient['me']>().mockRejectedValue(unexpected),
    faucet: {
      receipt: vi.fn<DexClient['faucet']['receipt']>().mockRejectedValue(unexpected),
      instruments: vi.fn<DexClient['faucet']['instruments']>().mockRejectedValue(unexpected),
      balances: vi.fn<DexClient['faucet']['balances']>().mockRejectedValue(unexpected),
      prepareClaim: vi.fn<DexClient['faucet']['prepareClaim']>().mockRejectedValue(unexpected),
      prepareWalletGrant: vi.fn<DexClient['faucet']['prepareWalletGrant']>().mockRejectedValue(unexpected),
      submitClaim: vi.fn<DexClient['faucet']['submitClaim']>().mockRejectedValue(unexpected),
    },
    onboarding: {
      mine: vi.fn<DexClient['onboarding']['mine']>().mockRejectedValue(unexpected),
      ensureWalletUser: vi.fn<DexClient['onboarding']['ensureWalletUser']>().mockRejectedValue(unexpected),
      submitApplication: vi.fn<DexClient['onboarding']['submitApplication']>().mockRejectedValue(unexpected),
      get: vi.fn<DexClient['onboarding']['get']>().mockRejectedValue(unexpected),
      prepareParty: vi.fn<DexClient['onboarding']['prepareParty']>().mockRejectedValue(unexpected),
      submitParty: vi.fn<DexClient['onboarding']['submitParty']>().mockRejectedValue(unexpected),
      challengeParty: vi.fn<DexClient['onboarding']['challengeParty']>().mockRejectedValue(unexpected),
      confirmPartyChallenge: vi.fn<DexClient['onboarding']['confirmPartyChallenge']>().mockRejectedValue(unexpected),
      discardPartyChallenge: vi.fn<DexClient['onboarding']['discardPartyChallenge']>().mockRejectedValue(unexpected),
      retryIssuance: vi.fn<DexClient['onboarding']['retryIssuance']>().mockRejectedValue(unexpected),
    },
    pools: { list: vi.fn<DexClient['pools']['list']>().mockRejectedValue(unexpected) },
    admin: {
      listOnboardings: vi.fn<DexClient['admin']['listOnboardings']>().mockRejectedValue(unexpected),
      reviewOnboarding: vi.fn<DexClient['admin']['reviewOnboarding']>().mockRejectedValue(unexpected),
    },
  } satisfies DexClient;
}
