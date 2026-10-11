import type { Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { FaucetPreparation, FaucetResult, FaucetStatusQuery, PrepareFaucetClaimInput } from '../../types/token.js';
import type { SubmitSignatureInput } from '../../types/swap.js';

/**
 * The development faucet grants the requested amounts of test tokens. These
 * routes exist only where the venue enables development tokens.
 */

/** Reads a preparation's claim, or the caller's latest claim when omitted. */
export async function getFaucetStatus(
  send: Send,
  query?: FaucetStatusQuery,
  options?: RequestOptions,
): Promise<FaucetResult> {
  return send<FaucetResult>(
    {
      method: 'GET',
      path: '/v1/dev/faucet',
      query: { preparationId: query?.preparationId },
    },
    options,
  );
}

/**
 * Builds the claim transaction and says exactly what it grants.
 *
 * Completed claims leave the caller free to prepare another claim. Omitting
 * the input requests the deployment's default test-token amounts.
 */
export async function prepareFaucetClaim(
  send: Send,
  input?: PrepareFaucetClaimInput,
  options?: RequestOptions,
): Promise<FaucetPreparation> {
  return send<FaucetPreparation>({ method: 'POST', path: '/v1/dev/faucet/prepare', body: input }, options);
}

/** Submits the signed claim. The answer says where it got to, not that it landed. */
export async function submitFaucetClaim(
  send: Send,
  input: SubmitSignatureInput,
  options?: RequestOptions,
): Promise<FaucetResult> {
  return send<FaucetResult>({ method: 'POST', path: '/v1/dev/faucet/submit', body: input }, options);
}
