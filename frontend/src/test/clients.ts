import type { DexClient } from '../lib/api/port';
import type { Profile } from '../lib/api/types';
import type { Session } from '../app/runtime';

export function keycloakSession(profile: Profile): Session {
  return {
    mode: 'keycloak',
    current: profile,
    loading: false,
    auth: {
      status: 'authenticated',
      principal: {
        issuer: 'http://localhost:18082/realms/Dex',
        subject: profile.accountId,
        username: profile.accountId,
      },
      error: null,
    },
  };
}

/** An operation the test under way never reaches, and fails loudly if it does. */
function unused(name: string) {
  return () => Promise.reject(new Error(`${name} is not part of this test`));
}

/** An operator workspace authorized by the venue, including before its first pool exists. */
export function operatedBy(partyId: string): DexClient['governance']['status'] {
  return () =>
    Promise.resolve({
      activeOperator: partyId,
      operating: true,
      candidates: [],
      traders: [],
      pools: [],
    });
}

/**
 * A complete client whose every operation is refused, with the few a test needs
 * supplied.
 *
 * The port is the whole backend surface, so a literal would have to name every
 * operation to satisfy it, and each test would then have to grow whenever the
 * venue gains a route it does not exercise.
 */
export function testClient(parts: {
  me?: DexClient['me'];
  activity?: DexClient['activity'];
  onboarding?: Partial<DexClient['onboarding']>;
  pools?: Partial<DexClient['pools']>;
  swaps?: Partial<DexClient['swaps']>;
  lp?: Partial<DexClient['lp']>;
  tokens?: Partial<DexClient['tokens']>;
  admin?: Partial<Omit<DexClient['admin'], 'settlements'>>;
  settlements?: Partial<DexClient['admin']['settlements']>;
  governance?: Partial<DexClient['governance']>;
}): DexClient {
  return {
    me: parts.me ?? unused('me'),
    activity: parts.activity ?? unused('activity'),
    onboarding: {
      mine: unused('onboarding.mine'),
      submitApplication: unused('onboarding.submitApplication'),
      get: unused('onboarding.get'),
      prepareParty: unused('onboarding.prepareParty'),
      confirmParty: unused('onboarding.confirmParty'),
      ...parts.onboarding,
    },
    pools: {
      access: () => Promise.resolve([]),
      requestAccess: unused('pools.requestAccess'),
      list: unused('pools.list'),
      get: unused('pools.get'),
      market: unused('pools.market'),
      marketPreview: unused('pools.marketPreview'),
      marketHistory: unused('pools.marketHistory'),
      marketSparkline: unused('pools.marketSparkline'),
      ...parts.pools,
    },
    swaps: {
      quote: unused('swaps.quote'),
      prepare: unused('swaps.prepare'),
      submit: unused('swaps.submit'),
      get: unused('swaps.get'),
      prepareCancellation: unused('swaps.prepareCancellation'),
      submitCancellation: unused('swaps.submitCancellation'),
      activity: unused('swaps.activity'),
      ...parts.swaps,
    },
    lp: {
      quoteDeposit: unused('lp.quoteDeposit'),
      prepareDeposit: unused('lp.prepareDeposit'),
      submitDeposit: unused('lp.submitDeposit'),
      getDeposit: unused('lp.getDeposit'),
      quoteWithdrawal: unused('lp.quoteWithdrawal'),
      prepareWithdrawal: unused('lp.prepareWithdrawal'),
      submitWithdrawal: unused('lp.submitWithdrawal'),
      getWithdrawal: unused('lp.getWithdrawal'),
      positions: unused('lp.positions'),
      deposits: unused('lp.deposits'),
      withdrawals: unused('lp.withdrawals'),
      prepareDepositCancellation: unused('lp.prepareDepositCancellation'),
      submitDepositCancellation: unused('lp.submitDepositCancellation'),
      prepareWithdrawalCancellation: unused('lp.prepareWithdrawalCancellation'),
      submitWithdrawalCancellation: unused('lp.submitWithdrawalCancellation'),
      ...parts.lp,
    },
    tokens: {
      balances: unused('tokens.balances'),
      faucetStatus: unused('tokens.faucetStatus'),
      prepareFaucetClaim: unused('tokens.prepareFaucetClaim'),
      submitFaucetClaim: unused('tokens.submitFaucetClaim'),
      ...parts.tokens,
    },
    admin: {
      listOnboardings: unused('admin.listOnboardings'),
      reviewOnboarding: unused('admin.reviewOnboarding'),
      poolCreationOptions: unused('admin.poolCreationOptions'),
      listPoolProposals: unused('admin.listPoolProposals'),
      createPoolProposal: unused('admin.createPoolProposal'),
      getPoolProposal: unused('admin.getPoolProposal'),
      withdrawPoolProposal: unused('admin.withdrawPoolProposal'),
      listPools: unused('admin.listPools'),
      setPoolPaused: unused('admin.setPoolPaused'),
      ...parts.admin,
      settlements: {
        requests: unused('admin.settlements.requests'),
        setDeferred: unused('admin.settlements.setDeferred'),
        preview: unused('admin.settlements.preview'),
        previewRequest: unused('admin.settlements.previewRequest'),
        list: unused('admin.settlements.list'),
        history: unused('admin.settlements.history'),
        get: unused('admin.settlements.get'),
        run: unused('admin.settlements.run'),
        policy: unused('admin.settlements.policy'),
        updatePolicy: unused('admin.settlements.updatePolicy'),
        monitoring: unused('admin.settlements.monitoring'),
        ...parts.settlements,
      },
    },
    governance: {
      listAccessRequests: () => Promise.resolve([]),
      decideAccessRequest: unused('governance.decideAccessRequest'),
      listPoolProposals: unused('governance.listPoolProposals'),
      poolProposalOptions: unused('governance.poolProposalOptions'),
      decidePoolProposal: unused('governance.decidePoolProposal'),
      status: unused('governance.status'),
      propose: unused('governance.propose'),
      decide: unused('governance.decide'),
      approveAccess: unused('governance.approveAccess'),
      ...parts.governance,
    },
  };
}
