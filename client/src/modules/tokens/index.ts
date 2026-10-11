import type { Send } from '../../core/http.js';
import { getBalances } from './balances.js';
import { getFaucetStatus, prepareFaucetClaim, submitFaucetClaim } from './faucet.js';
import type { TokensApi } from './types.js';

export function createTokensApi(send: Send): TokensApi {
  return {
    balances: (options) => getBalances(send, options),
    faucetStatus: (query, options) => getFaucetStatus(send, query, options),
    prepareFaucetClaim: (input, options) => prepareFaucetClaim(send, input, options),
    submitFaucetClaim: (input, options) => submitFaucetClaim(send, input, options),
  };
}

export type { TokensApi } from './types.js';
