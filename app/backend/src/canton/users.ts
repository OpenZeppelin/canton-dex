import { dexIdentityProviderId } from '../platform/config.js';
import { object, type Ledger } from './ledger.js';

/**
 * Creates a Ledger API user under the DEX issuer. Traders start with no rights.
 * Only bootstrap requests the scoped administrator right for the browser operator.
 * A retry checks the existing user is active in that provider and restores the
 * operator's scoped right if it is missing.
 */
export async function ensureDexLedgerUser(provider: Ledger['provider'], userId: string, idpAdmin = false): Promise<void> {
  const user = { id: userId, identityProviderId: dexIdentityProviderId };
  const rights = idpAdmin ? [{ kind: { IdentityProviderAdmin: { value: {} } } }] : [];
  let result: unknown;
  let existing = false;
  try {
    result = await provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/users', body: {
        user, rights,
      },
    } });
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) ||
      (error.code !== 'USER_ALREADY_EXISTS' && error.code !== 6)) throw error;
    result = await provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'get', resource: '/v2/users/{user-id}', path: { 'user-id': userId },
      query: { 'identity-provider-id': dexIdentityProviderId },
    } });
    existing = true;
  }
  const actual = object(object(result).user);
  if (actual.id !== userId || actual.identityProviderId !== dexIdentityProviderId || actual.isDeactivated === true) {
    throw new Error('The Ledger API user does not match the active DEX identity');
  }
  if (existing && idpAdmin) {
    await provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
      body: { userId, identityProviderId: dexIdentityProviderId, rights },
    } });
  }
}
