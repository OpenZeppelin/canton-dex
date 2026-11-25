import { object, text } from '../canton/ledger.js';
import { dexAudience, dexIdentityProviderId, keycloakInternalUrl, required } from '../platform/config.js';

/** Creates the confidential trader-provisioning client in new or previously imported DEX realms. */
export async function ensureProvisionerClient(): Promise<void> {
  const admin = await fetch(`${keycloakInternalUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      grant_type: 'password', client_id: 'admin-cli', username: required('KEYCLOAK_ADMIN'), password: required('KEYCLOAK_ADMIN_PASSWORD'),
    }),
  });
  if (!admin.ok) throw new Error(`Keycloak bootstrap authentication failed (HTTP ${String(admin.status)})`);
  const token = text(object(await admin.json()).access_token);
  const clients = new URL(`${keycloakInternalUrl}/admin/realms/${encodeURIComponent(dexIdentityProviderId)}/clients`);
  const clientId = required('DEX_PROVISIONER_CLIENT_ID');
  const lookup = new URL(clients);
  lookup.searchParams.set('clientId', clientId);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const existing = await fetch(lookup, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!existing.ok) throw new Error(`Keycloak client lookup failed (HTTP ${String(existing.status)})`);
  const matches: unknown = await existing.json();
  if (!Array.isArray(matches) || matches.length > 1) throw new Error('Unexpected Keycloak client lookup result');
  const policy = {
    clientId, enabled: true, protocol: 'openid-connect', publicClient: false, standardFlowEnabled: false,
    implicitFlowEnabled: false, directAccessGrantsEnabled: false, serviceAccountsEnabled: true, fullScopeAllowed: false,
    clientAuthenticatorType: 'client-secret',
  };
  if (matches.length) {
    const actual = object(matches[0]);
    if (Object.entries(policy).some(([key, value]) => actual[key] !== value)) {
      throw new Error('Existing trader-provisioning client has unexpected authentication or grant settings');
    }
    return;
  }
  const created = await fetch(clients, {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      ...policy, secret: required('DEX_PROVISIONER_CLIENT_SECRET'), defaultClientScopes: ['basic'], optionalClientScopes: [],
      protocolMappers: [{
        name: 'ledger-audience', protocol: policy.protocol, protocolMapper: 'oidc-audience-mapper',
        config: { 'included.custom.audience': dexAudience, 'access.token.claim': 'true' },
      }],
    }),
  });
  if (created.status !== 201) throw new Error(`Could not create the trader-provisioning client (HTTP ${String(created.status)})`);
}
