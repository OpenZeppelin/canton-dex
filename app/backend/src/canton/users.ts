import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { dexDiscoveryUrl, dexIdentityProviderId, required } from '../platform/config.js';
import { object, serviceTokens, type Ledger } from './ledger.js';

let provisioner: ReturnType<typeof serviceTokens> | undefined;

/** Gets the server-side account's short-lived token for managing users in the DEX identity provider. */
export function provisionerToken(): Promise<string> {
  provisioner ??= serviceTokens({
    configUrl: dexDiscoveryUrl, clientId: required('DEX_PROVISIONER_CLIENT_ID'), clientSecret: required('DEX_PROVISIONER_CLIENT_SECRET'),
  });
  return provisioner.getAccessToken();
}

/**
 * Creates a Ledger API user under the DEX issuer. Human accounts start with no rights.
 * Bootstrap supplies the provisioner's scoped right. A retry verifies the identity
 * before granting missing rights.
 */
export async function ensureDexLedgerUser(provider: Ledger['provider'], userId: string, rights: LedgerCommonSchemas['Right'][] = []): Promise<void> {
  const user = { id: userId, identityProviderId: dexIdentityProviderId };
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
  if (existing && rights.length) {
    await provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
      body: { userId, identityProviderId: dexIdentityProviderId, rights },
    } });
  }
}
