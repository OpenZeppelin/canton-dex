import { object, text } from '../canton/ledger.js';
import { dexAudience, dexIdentityProviderId, keycloakInternalUrl, required } from '../platform/config.js';

/** Completes the operator profile and provisions the service client in the DEX realm. */
export async function ensureKeycloakIdentities(operatorSubject: string): Promise<void> {
  const admin = await fetch(`${keycloakInternalUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      grant_type: 'password', client_id: 'admin-cli', username: required('KEYCLOAK_ADMIN'), password: required('KEYCLOAK_ADMIN_PASSWORD'),
    }),
  });
  if (!admin.ok) throw new Error(`Keycloak bootstrap authentication failed (HTTP ${String(admin.status)})`);
  const token = text(object(await admin.json()).access_token);
  const realm = `${keycloakInternalUrl}/admin/realms/${encodeURIComponent(dexIdentityProviderId)}`;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  await ensureOperatorEmail(`${realm}/users/${encodeURIComponent(operatorSubject)}`, headers);
  await ensureProvisionerClient(new URL(`${realm}/clients`), headers);
}

async function ensureOperatorEmail(url: string, headers: Record<string, string>): Promise<void> {
  const profile = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (!profile.ok) throw new Error(`Keycloak operator lookup failed (HTTP ${String(profile.status)})`);
  if (object(await profile.json()).email) return;
  const updated = await fetch(url, {
    method: 'PUT', headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ email: required('DEX_DEMO_OPERATOR_EMAIL') }),
  });
  if (!updated.ok) throw new Error(`Could not set the operator email (HTTP ${String(updated.status)})`);
}

async function ensureProvisionerClient(clients: URL, headers: Record<string, string>): Promise<void> {
  const clientId = required('DEX_PROVISIONER_CLIENT_ID');
  const lookup = new URL(clients);
  lookup.searchParams.set('clientId', clientId);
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
