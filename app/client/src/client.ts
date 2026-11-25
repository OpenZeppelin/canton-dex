import { createSend, get, post, segment } from './core/http.js';
import { createOnboardingApi } from './modules/onboarding/index.js';
import type { DexClientConfig, RequestOptions } from './types/common.js';
import type { Onboarding, ReviewDecisionInput } from './types/onboarding.js';
import type { PoolSummary } from './types/pool.js';
import type { Profile } from './types/profile.js';

/**
 * Creates a client for the DEX backend at `baseUrl`. It reads the access token for
 * each authenticated request and never retries a request. Invalid configuration
 * throws `TypeError` before any request is sent.
 */
export function createDexClient(config: DexClientConfig) {
  const send = createSend(config);
  return {
    /**
     * Reads the Canton Ledger API version without an access token. Uses a ten-second
     * timeout unless the caller supplies an abort signal. Rejects a missing or blank version.
     */
    async getLedgerVersion(options?: RequestOptions) {
      const { version } = await send<{ version?: unknown }>(
        { method: 'GET', path: '/v1/ledger/version', public: true },
        { signal: options?.signal ?? AbortSignal.timeout(10_000) },
      );
      if (typeof version !== 'string' || !version.trim()) {
        throw new Error('DEX API returned an invalid ledger version');
      }
      return { version };
    },
    /** Returns the signed-in account's stored role and current party binding. */
    me: (options?: RequestOptions) => get<Profile>(send, '/v1/me', options),
    onboarding: createOnboardingApi(send),
    pools: {
      /** Returns pools the operator can approve for onboarding; other accounts receive an empty list. */
      list: (options?: RequestOptions) => get<PoolSummary[]>(send, '/v1/pools', options),
    },
    admin: {
      /** Lists all applications, oldest first. Requires an operator account. */
      listOnboardings: (options?: RequestOptions) => get<Onboarding[]>(send, '/v1/admin/onboardings', options),
      /**
       * Records an operator's decision. Approval requires at least one pool under the
       * operator's current authority and alone does not grant ledger access. An identical
       * repeat by the same operator returns the saved review; a change fails with HTTP 409.
       */
      reviewOnboarding: (onboardingId: string, input: ReviewDecisionInput, options?: RequestOptions) =>
        post<Onboarding>(send, `/v1/admin/onboardings/${segment(onboardingId)}/review`, input, options),
    },
  };
}

export type DexClient = ReturnType<typeof createDexClient>;
