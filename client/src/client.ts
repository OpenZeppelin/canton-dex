/**
 * Creates a typed HTTP client for account, pool and request workflows.
 *
 * @packageDocumentation
 */
import { listActivity } from './activity.js';
import { createSend, get } from './core/http.js';
import { createAdminApi, type AdminApi } from './modules/admin/index.js';
import { createGovernanceApi, type GovernanceApi } from './modules/governance/index.js';
import { createLpApi, type LpApi } from './modules/lp/index.js';
import { createOnboardingApi, type OnboardingApi } from './modules/onboarding/index.js';
import { createPoolsApi, type PoolsApi } from './modules/pools/index.js';
import { createSwapsApi, type SwapsApi } from './modules/swaps/index.js';
import { createTokensApi, type TokensApi } from './modules/tokens/index.js';
import type { Activity, ActivityQuery } from './types/activity.js';
import type { DexClientConfig, RequestOptions } from './types/common.js';
import type { Profile } from './types/profile.js';

/**
 * The typed HTTP interface to the Canton DEX backend.
 *
 * The backend provides quotes and transaction preparations. Callers supply
 * wallet signatures for submissions; the backend coordinates ledger execution.
 */
export interface DexClient {
  /**
   * Returns the caller's profile and stored role. The backend creates a trader
   * account when it first authenticates a new identity.
   */
  me(options?: RequestOptions): Promise<Profile>;
  /** Returns one page of the caller's swaps, deposits and withdrawals. */
  activity(query?: ActivityQuery, options?: RequestOptions): Promise<Activity>;
  readonly onboarding: OnboardingApi;
  readonly pools: PoolsApi;
  readonly swaps: SwapsApi;
  readonly lp: LpApi;
  readonly tokens: TokensApi;
  readonly admin: AdminApi;
  readonly governance: GovernanceApi;
}

/**
 * Builds a client bound to one base URL and one token provider.
 *
 * Each client requests a token independently for every HTTP call and keeps no
 * session or token cache. The backend resolves the token's identity to an account
 * and uses that account's stored role and party.
 */
export function createDexClient(config: DexClientConfig): DexClient {
  const send = createSend(config);
  return {
    me: async (options) => get(send, '/v1/me', options),
    activity: (query, options) => listActivity(send, 'all', query, options),
    onboarding: createOnboardingApi(send),
    pools: createPoolsApi(send),
    swaps: createSwapsApi(send),
    lp: createLpApi(send),
    tokens: createTokensApi(send),
    admin: createAdminApi(send),
    governance: createGovernanceApi(send),
  };
}
