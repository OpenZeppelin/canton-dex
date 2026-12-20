import type { Balance, DexClient, PoolSummary } from '@canton-dex/client';
import * as wallets from '@canton-dex/client/wallets';
import { vi } from 'vitest';

export function createPoolForTest(poolId: string, baseSymbol: string, spotPrice: string | null = null): PoolSummary {
  return {
    poolId,
    name: `${baseSymbol}/cUSDC`,
    baseSymbol,
    quoteSymbol: 'cUSDC',
    baseAdmin: 'dvv',
    quoteAdmin: 'dvv',
    baseDecimals: 8,
    quoteDecimals: 6,
    hasPoolAccess: true,
    spotPrice,
    lpSymbol: `lp:${poolId}`,
    lpAdmin: 'dvv',
    reserves: null,
    paused: false,
  };
}

export const reviewablePools = [createPoolForTest('p1', 'dCBTC'), createPoolForTest('p2', 'deXAU')];

export function createBalanceForTest(instrumentId: string, available: string, largestUnlocked = available): Balance {
  return { admin: 'dvv', instrumentId, available, largestUnlocked, locked: '0' };
}

export function mockPoolBalances(client: ReturnType<typeof createClientForTest>, balances: Balance[]) {
  client.faucet.listBalances.mockResolvedValue(balances);
  vi.spyOn(wallets, 'listCip103Balances').mockResolvedValue(balances);
}

export function createClientForTest() {
  const unexpected = new Error('Set a response for this DEX client method in the test');
  return {
    loadProfile: vi.fn<DexClient['loadProfile']>().mockRejectedValue(unexpected),
    faucet: {
      findClaim: vi.fn<DexClient['faucet']['findClaim']>().mockRejectedValue(unexpected),
      listClaims: vi.fn<DexClient['faucet']['listClaims']>().mockRejectedValue(unexpected),
      listInstruments: vi.fn<DexClient['faucet']['listInstruments']>().mockRejectedValue(unexpected),
      listBalances: vi.fn<DexClient['faucet']['listBalances']>().mockRejectedValue(unexpected),
      prepareSnapClaim: vi.fn<DexClient['faucet']['prepareSnapClaim']>().mockRejectedValue(unexpected),
      prepareCip103Grant: vi.fn<DexClient['faucet']['prepareCip103Grant']>().mockRejectedValue(unexpected),
      submitSnapClaim: vi.fn<DexClient['faucet']['submitSnapClaim']>().mockRejectedValue(unexpected),
    },
    onboarding: {
      loadOwnOnboarding: vi.fn<DexClient['onboarding']['loadOwnOnboarding']>().mockRejectedValue(unexpected),
      ensureWalletUser: vi.fn<DexClient['onboarding']['ensureWalletUser']>().mockRejectedValue(unexpected),
      submitApplication: vi.fn<DexClient['onboarding']['submitApplication']>().mockRejectedValue(unexpected),
      loadOnboarding: vi.fn<DexClient['onboarding']['loadOnboarding']>().mockRejectedValue(unexpected),
      prepareParty: vi.fn<DexClient['onboarding']['prepareParty']>().mockRejectedValue(unexpected),
      submitParty: vi.fn<DexClient['onboarding']['submitParty']>().mockRejectedValue(unexpected),
      challengeParty: vi.fn<DexClient['onboarding']['challengeParty']>().mockRejectedValue(unexpected),
      confirmPartyChallenge: vi.fn<DexClient['onboarding']['confirmPartyChallenge']>().mockRejectedValue(unexpected),
      discardPartyChallenge: vi.fn<DexClient['onboarding']['discardPartyChallenge']>().mockRejectedValue(unexpected),
      retryIssuance: vi.fn<DexClient['onboarding']['retryIssuance']>().mockRejectedValue(unexpected),
    },
    pools: { listPools: vi.fn<DexClient['pools']['listPools']>().mockRejectedValue(unexpected) },
    positions: { listPositions: vi.fn<DexClient['positions']['listPositions']>().mockRejectedValue(unexpected) },
    swaps: {
      loadSwapSnapshot: vi.fn<DexClient['swaps']['loadSwapSnapshot']>().mockRejectedValue(unexpected),
      loadSwapAuthorization: vi.fn<DexClient['swaps']['loadSwapAuthorization']>().mockRejectedValue(unexpected),
      listOwnSwapRequests: vi.fn<DexClient['swaps']['listOwnSwapRequests']>().mockRejectedValue(unexpected),
      reconcileSwapRequest: vi.fn<DexClient['swaps']['reconcileSwapRequest']>().mockRejectedValue(unexpected),
      listSwapRequests: vi.fn<DexClient['swaps']['listSwapRequests']>().mockRejectedValue(unexpected),
      loadSwapRecovery: vi.fn<DexClient['swaps']['loadSwapRecovery']>().mockRejectedValue(unexpected),
      prepareSnapSwap: vi.fn<DexClient['swaps']['prepareSnapSwap']>().mockRejectedValue(unexpected),
      submitSnapSwap: vi.fn<DexClient['swaps']['submitSnapSwap']>().mockRejectedValue(unexpected),
      prepareSwapRecovery: vi.fn<DexClient['swaps']['prepareSwapRecovery']>().mockRejectedValue(unexpected),
      submitSwapRecovery: vi.fn<DexClient['swaps']['submitSwapRecovery']>().mockRejectedValue(unexpected),
    },
    depositRequests: {
      quoteDeposit: vi.fn<DexClient['depositRequests']['quoteDeposit']>().mockRejectedValue(unexpected),
      prepareDeposit: vi.fn<DexClient['depositRequests']['prepareDeposit']>().mockRejectedValue(unexpected),
      submitDeposit: vi.fn<DexClient['depositRequests']['submitDeposit']>().mockRejectedValue(unexpected),
      reconcileDeposit: vi.fn<DexClient['depositRequests']['reconcileDeposit']>().mockRejectedValue(unexpected),
      listDepositRequests: vi.fn<DexClient['depositRequests']['listDepositRequests']>().mockRejectedValue(unexpected),
    },
    withdrawalRequests: {
      quoteWithdrawal: vi.fn<DexClient['withdrawalRequests']['quoteWithdrawal']>().mockRejectedValue(unexpected),
      prepareWithdrawal: vi.fn<DexClient['withdrawalRequests']['prepareWithdrawal']>().mockRejectedValue(unexpected),
      submitWithdrawal: vi.fn<DexClient['withdrawalRequests']['submitWithdrawal']>().mockRejectedValue(unexpected),
      reconcileWithdrawal: vi
        .fn<DexClient['withdrawalRequests']['reconcileWithdrawal']>()
        .mockRejectedValue(unexpected),
      listWithdrawalRequests: vi
        .fn<DexClient['withdrawalRequests']['listWithdrawalRequests']>()
        .mockRejectedValue(unexpected),
    },
    governance: {
      listPoolProposalReviews: vi
        .fn<DexClient['governance']['listPoolProposalReviews']>()
        .mockRejectedValue(unexpected),
      acceptPoolProposal: vi.fn<DexClient['governance']['acceptPoolProposal']>().mockRejectedValue(unexpected),
      rejectPoolProposal: vi.fn<DexClient['governance']['rejectPoolProposal']>().mockRejectedValue(unexpected),
    },
    admin: {
      loadPoolProposalOptions: vi.fn<DexClient['admin']['loadPoolProposalOptions']>().mockRejectedValue(unexpected),
      reviewPoolProposal: vi.fn<DexClient['admin']['reviewPoolProposal']>().mockRejectedValue(unexpected),
      authorizePoolProposal: vi.fn<DexClient['admin']['authorizePoolProposal']>().mockRejectedValue(unexpected),
      listPoolProposals: vi.fn<DexClient['admin']['listPoolProposals']>().mockResolvedValue([]),
      listPoolSeeds: vi.fn<DexClient['admin']['listPoolSeeds']>().mockResolvedValue([]),
      withdrawPoolProposal: vi.fn<DexClient['admin']['withdrawPoolProposal']>().mockRejectedValue(unexpected),
      recoverPoolSeed: vi.fn<DexClient['admin']['recoverPoolSeed']>().mockRejectedValue(unexpected),
      listOnboardings: vi.fn<DexClient['admin']['listOnboardings']>().mockRejectedValue(unexpected),
      reviewOnboarding: vi.fn<DexClient['admin']['reviewOnboarding']>().mockRejectedValue(unexpected),
      pausePool: vi.fn<DexClient['admin']['pausePool']>().mockRejectedValue(unexpected),
      resumePool: vi.fn<DexClient['admin']['resumePool']>().mockRejectedValue(unexpected),
    },
  } satisfies DexClient;
}
