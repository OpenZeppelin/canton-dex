import { get, post, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { SubmitSignatureInput } from '../../types/swap.js';
import type {
  FaucetPreparation,
  FaucetResult,
  FaucetStatusQuery,
  PrepareFaucetClaimInput,
  TokenBalances,
} from '../../types/token.js';

/**
 * The caller's balances and development faucet claims.
 * Faucet routes return 404 where the deployment has no development tokens.
 */
export interface TokensApi {
  /** Default-account balances for every venue instrument, including zero balances. */
  balances(options?: RequestOptions): Promise<TokenBalances>;
  /** Reads a preparation's claim, or the caller's latest claim when omitted. */
  faucetStatus(query?: FaucetStatusQuery, options?: RequestOptions): Promise<FaucetResult>;
  /**
   * Prepares the exact test-token amounts to sign, or deployment defaults when
   * omitted. A completed claim permits another claim.
   */
  prepareFaucetClaim(input?: PrepareFaucetClaimInput, options?: RequestOptions): Promise<FaucetPreparation>;
  /** Submits the signature and returns the claim's current progress, which may await confirmation. */
  submitFaucetClaim(input: SubmitSignatureInput, options?: RequestOptions): Promise<FaucetResult>;
}

export function createTokensApi(send: Send): TokensApi {
  return {
    balances: async (options) => get(send, '/v1/balances', options),
    faucetStatus: async (query, options) =>
      get(send, '/v1/dev/faucet', options, { preparationId: query?.preparationId }),
    prepareFaucetClaim: async (input, options) => post(send, '/v1/dev/faucet/prepare', input, options),
    submitFaucetClaim: async (input, options) => post(send, '/v1/dev/faucet/submit', input, options),
  };
}
