import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { V3_6Provider as Ops } from '@canton-network/core-ledger-client-types';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { array, Ledger, ledgerForCaller, object, serviceTokens, text } from '../backend/src/canton/ledger.js';
import { ensureDexLedgerUser, provisionerToken } from '../backend/src/canton/users.js';
import {
  dexAudience, dexIdentityProviderId, keycloakInternalUrl, keycloakIssuer, keycloakJwksUrl,
  ledgerApiUrl, operatorCredentials, required,
} from '../backend/src/platform/config.js';
import type { Db } from '../backend/src/platform/database.js';

/** Reads the user's Ledger API rights in the caller's identity provider. */
async function userRights(provider: Ledger['provider'], userId: string) {
  const { rights } = await provider.request<Ops.GetV2UsersUserIdRights>({ method: 'ledgerApi', params: {
    requestMethod: 'get', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
  } });
  return rights ?? [];
}

async function defaultServiceRights(
  ledger: Ledger, userId: string, primaryParty: string, initialRights: { actAs?: string[]; readAs?: string[] } = {},
) {
  const user = await (await ledger.sdk()).user.create({ userId, primaryParty, userRights: initialRights });
  if (user.id !== userId || (user.primaryParty ?? '') !== primaryParty || user.isDeactivated === true || user.identityProviderId) {
    throw new Error('The Ledger service user must be active in the default identity provider with the expected primary party');
  }
  return userRights(ledger.provider, userId);
}

/** Binds the venue service to its operator party and grants read access to the DVV. */
async function ensureOperatorUser(ledger: Ledger, party: string, dvv: string): Promise<void> {
  const userId = operatorCredentials.userId;
  const requiredRights = { actAs: [party], readAs: [dvv] };
  const rights = await defaultServiceRights(ledger, userId, party, requiredRights);
  const canAct = { kind: { CanActAs: { value: { party } } } };
  const readAs = (reader: string) => ({ kind: { CanReadAs: { value: { party: reader } } } });
  const needed = [canAct, readAs(dvv)];
  const allowed = [...needed, readAs(party)];
  if (rights.some((right) => !allowed.some((entry) => isDeepStrictEqual(entry, right)))) {
    throw new Error('The operator service has unexpected Ledger API rights');
  }
  if (needed.some((entry) => !rights.some((right) => isDeepStrictEqual(right, entry)))) {
    await (await ledger.sdk()).user.rights.grant({ userId, userRights: requiredRights });
  }
}

async function ensureIdentityProvider(administrator: Ledger): Promise<void> {
  const desired = {
    identityProviderId: dexIdentityProviderId, issuer: keycloakIssuer, jwksUrl: keycloakJwksUrl.href, audience: dexAudience,
  };
  const { identityProviderConfigs } = await administrator.provider.request<Ops.GetV2Idps>({ method: 'ledgerApi', params: {
    requestMethod: 'get', resource: '/v2/idps',
  } });
  const provider = identityProviderConfigs.find((entry) => entry.identityProviderId === dexIdentityProviderId);
  if (!provider) {
    await administrator.provider.request<Ops.PostV2Idps>({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/idps', body: { identityProviderConfig: desired },
    } });
  } else if (provider.issuer !== desired.issuer || provider.jwksUrl !== desired.jwksUrl ||
    provider.audience !== desired.audience || provider.isDeactivated === true) {
    throw new Error('The participant identity provider does not match the DEX realm');
  }
}

async function keycloakAdmin() {
  const admin = await fetch(`${keycloakInternalUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      grant_type: 'password', client_id: 'admin-cli', username: required('KEYCLOAK_ADMIN'), password: required('KEYCLOAK_ADMIN_PASSWORD'),
    }),
  });
  if (!admin.ok) throw new Error(`Keycloak bootstrap authentication failed (HTTP ${String(admin.status)})`);
  const token = text(object(await admin.json()).access_token);
  return async (realm: string, path: string, body?: object): Promise<unknown> => {
    const response = await fetch(`${keycloakInternalUrl}/admin/realms/${encodeURIComponent(realm)}/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`Keycloak identity ${body ? 'setup' : 'lookup'} failed (HTTP ${String(response.status)})`);
    return response.status === 201 || response.status === 204 ? undefined : response.json();
  };
}

type KeycloakAdmin = Awaited<ReturnType<typeof keycloakAdmin>>;

const machinePolicy = {
  enabled: true, protocol: 'openid-connect', clientAuthenticatorType: 'client-secret', publicClient: false,
  fullScopeAllowed: false, serviceAccountsEnabled: true, standardFlowEnabled: false,
  implicitFlowEnabled: false, directAccessGrantsEnabled: false,
};

async function machineClient(admin: KeycloakAdmin, realm: string, clientId: string, createWithScopes?: string[]) {
  const query = `clients?${new URLSearchParams({ clientId }).toString()}`;
  let clients = array(await admin(realm, query));
  if (!clients.length) {
    if (!createWithScopes) throw new Error(`The ${realm} realm is missing its declared client ${clientId}`);
    await admin(realm, 'clients', { ...machinePolicy, clientId, defaultClientScopes: createWithScopes, optionalClientScopes: [] });
    clients = array(await admin(realm, query));
  }
  const client = clients.length === 1 ? object(clients[0]) : undefined;
  if (client?.clientId !== clientId || Object.entries(machinePolicy).some(([field, expected]) => client[field] !== expected)) {
    throw new Error(`Unexpected authentication or grant settings for Keycloak client ${clientId}`);
  }
  const path = `clients/${encodeURIComponent(text(client.id))}`;
  const user = object(await admin(realm, `${path}/service-account-user`));
  if (user.enabled !== true) throw new Error(`The Keycloak service account for ${clientId} is disabled`);
  return { realm, clientId, path, userId: text(user.id) };
}

async function verifyServiceToken(client: Awaited<ReturnType<typeof machineClient>>, token: string, issuer: string, audience: string) {
  const keys = new URL(`${keycloakInternalUrl}/realms/${encodeURIComponent(client.realm)}/protocol/openid-connect/certs`);
  const { payload } = await jwtVerify(token, createRemoteJWKSet(keys), {
    issuer, audience, subject: client.userId, algorithms: ['RS256'], requiredClaims: ['exp'],
  });
  if (payload.azp !== client.clientId) throw new Error(`Keycloak returned a token for a different client than ${client.clientId}`);
}

async function importDemoOperator(admin: KeycloakAdmin, subject: string, username: string): Promise<void> {
  const email = required('DEX_DEMO_OPERATOR_EMAIL');
  await admin(dexIdentityProviderId, 'partialImport', {
    ifResourceExists: 'SKIP',
    users: [{
      id: subject, username, email, firstName: 'Venue', lastName: 'Operator', enabled: true,
      credentials: [{ type: 'password', value: required('DEX_DEMO_OPERATOR_PASSWORD') }],
    }],
  });
  const user = object(await admin(dexIdentityProviderId, `users/${encodeURIComponent(subject)}`));
  if (user.id !== subject || user.username !== username.toLowerCase() || user.email !== email.toLowerCase() ||
    user.enabled !== true || user.serviceAccountClientId != null) {
    throw new Error('The imported Keycloak user does not match the demo operator');
  }
}

async function traderProvisioner(admin: KeycloakAdmin) {
  const client = await machineClient(admin, dexIdentityProviderId, required('DEX_PROVISIONER_CLIENT_ID'));
  const token = await provisionerToken();
  await verifyServiceToken(client, token, keycloakIssuer, dexAudience);
  return { userId: client.userId, provider: ledgerForCaller(ledgerApiUrl, token) };
}

/** Authenticates the seed service before recovering any grants left by an interrupted run. */
export async function connectSeeder(administrator: Ledger) {
  const admin = await keycloakAdmin();
  const realm = 'AppProvider';
  const client = await machineClient(admin, realm, 'dex-demo-seeder', ['basic', 'audience_canton_network']);
  if ([required('DEX_DEMO_OPERATOR_SUBJECT'), operatorCredentials.userId, administrator.identity.userId].includes(client.userId)) {
    throw new Error('The demo seeder must have its own Ledger user');
  }
  const secret = object(await admin(realm, `${client.path}/client-secret`));
  const credentials = {
    configUrl: operatorCredentials.configUrl, clientId: client.clientId, clientSecret: text(secret.value), userId: client.userId,
  };
  await verifyServiceToken(client, await serviceTokens(credentials).getAccessToken(),
    new URL(realm, keycloakIssuer).href, required('AUTH_APP_PROVIDER_AUDIENCE'));
  return { admin, seeder: new Ledger(ledgerApiUrl, credentials) };
}

/** Provisions the service identities and binds the imported browser account to the venue operator. */
export async function provisionIdentities(
  administrator: Ledger, db: Db, operator: string, dvv: string, { admin, seeder }: Awaited<ReturnType<typeof connectSeeder>>,
): Promise<void> {
  await clearSeederRights(administrator, seeder.identity.userId, [operator, dvv]);
  const subject = required('DEX_DEMO_OPERATOR_SUBJECT');
  const username = required('DEX_DEMO_OPERATOR_USERNAME');
  const provisioner = await traderProvisioner(admin);
  const principals = [subject, operatorCredentials.userId, administrator.identity.userId, provisioner.userId, seeder.identity.userId];
  if (new Set(principals).size !== principals.length) throw new Error('The demo requires separate browser and service identities');
  await importDemoOperator(admin, subject, username);
  await ensureOperatorUser(administrator, operator, dvv);
  await ensureIdentityProvider(administrator);

  const adminRight = { kind: { IdentityProviderAdmin: { value: {} } } };
  await ensureDexLedgerUser(administrator.provider, provisioner.userId, [adminRight]);
  if (!isDeepStrictEqual(await userRights(provisioner.provider, provisioner.userId), [adminRight])) {
    throw new Error('Unexpected DEX provisioner rights');
  }
  await clearBrowserRights(administrator, provisioner.provider, subject);
  const account = await db.insertInto('accounts').values({
    id: randomUUID(), issuer: keycloakIssuer, subject, display_name: username, role: 'OPERATOR', party_id: operator,
  }).onConflict((conflict) => conflict.columns(['issuer', 'subject']).doUpdateSet({ role: 'OPERATOR', party_id: operator })
    .where((eb) => eb.or([eb('accounts.party_id', 'is', null), eb('accounts.party_id', '=', operator)])))
    .returning('id').executeTakeFirst();
  if (!account) throw new Error('The operator login is already bound to a different party');
}

async function clearSeederRights(administrator: Ledger, userId: string, parties: string[]): Promise<void> {
  const rights = await defaultServiceRights(administrator, userId, '');
  const allowed = parties.map(party => ({ kind: { CanActAs: { value: { party } } } }));
  if (rights.some(right => !allowed.some(entry => isDeepStrictEqual(entry, right)))) {
    throw new Error('The seed service has rights outside the demo venue');
  }
  await revokeRights(administrator, administrator.provider, '', userId, rights);
}

async function clearBrowserRights(administrator: Ledger, scoped: Ledger['provider'], subject: string): Promise<void> {
  const rights = await userRights(scoped, subject).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'USER_NOT_FOUND') return [];
    throw error;
  });
  await revokeRights(administrator, scoped, dexIdentityProviderId, subject, rights);
}

async function revokeRights(
  administrator: Ledger, reader: Ledger['provider'], identityProviderId: string, userId: string, rights: Awaited<ReturnType<typeof userRights>>,
): Promise<void> {
  if (!rights.length) return;
  await administrator.provider.request<Ops.PatchV2UsersUserIdRights>({ method: 'ledgerApi', params: {
    requestMethod: 'patch', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
    body: { userId, identityProviderId, rights },
  } });
  if ((await userRights(reader, userId)).length) throw new Error('The account still has Ledger API rights after revocation');
}
