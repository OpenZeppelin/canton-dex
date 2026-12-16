import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ensureDexLedgerUser } from '../backend/src/iam/ledger-user.js';
import {
  Ledger,
  createLedgerForCaller,
  createServiceTokens,
  listUserRights,
  type LedgerApi,
} from '../backend/src/canton/ledger.js';
import {
  dexAudience,
  dexIdentityProviderId,
  dvvCredentials,
  keycloakInternalUrl,
  keycloakIssuer,
  keycloakJwksUrl,
  ledgerApiUrl,
  operatorCredentials,
  requireEnv,
} from '../backend/src/platform/config.js';
import type { Db } from '../backend/src/platform/database.js';

/** The validator administrator and the demo seeder authenticate in the participant's own realm. */
export const appProviderDiscoveryUrl = new URL(
  `${keycloakInternalUrl}/realms/AppProvider/.well-known/openid-configuration`,
);

/** The participant administrator's ledger, with the validator credentials that `setting` reads. */
export function createAdministratorLedger(setting: (name: string) => string) {
  return new Ledger(ledgerApiUrl, {
    configUrl: appProviderDiscoveryUrl,
    clientId: setting('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_ID'),
    clientSecret: setting('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_SECRET'),
    userId: setting('AUTH_APP_PROVIDER_VALIDATOR_USER_ID'),
  });
}

async function ensureServiceUserRights(
  administrator: Ledger,
  reader: LedgerApi,
  userId: string,
  expectedRights: Awaited<ReturnType<typeof listUserRights>>,
  primaryParty?: string,
) {
  const mismatch = `The Ledger API rights for service user ${userId} do not match its configured rights`;
  const identity = primaryParty ? { primaryParty } : {};
  await ensureDexLedgerUser(administrator.api, userId, identity);
  const missingRights = async () => {
    const currentRights = await listUserRights(reader, userId);
    if (currentRights.some((right) => !expectedRights.some((expected) => isDeepStrictEqual(expected, right)))) {
      throw new Error(mismatch);
    }
    return expectedRights.filter((expected) => !currentRights.some((right) => isDeepStrictEqual(expected, right)));
  };
  const missing = await missingRights();
  if (!missing.length) return;
  await ensureDexLedgerUser(administrator.api, userId, { ...identity, rights: missing });
  if ((await missingRights()).length) throw new Error(mismatch);
}

/** Lets the operator service sign as the operator, read as the DVV and manage the DEX realm's Ledger API users. */
async function ensureOperatorUser(
  administrator: Ledger,
  operatorApi: LedgerApi,
  party: string,
  dvv: string,
): Promise<void> {
  const userId = operatorCredentials.userId;
  const rights = [
    { kind: { IdentityProviderAdmin: { value: {} } } },
    { kind: { CanActAs: { value: { party } } } },
    { kind: { CanReadAs: { value: { party: dvv } } } },
  ];
  await ensureServiceUserRights(administrator, operatorApi, userId, rights, party);
}

/** Registers the DEX realm on the participant. An existing registration must match the realm's token settings. */
async function ensureIdentityProvider(administrator: Ledger): Promise<void> {
  const desired = {
    identityProviderId: dexIdentityProviderId,
    issuer: keycloakIssuer,
    jwksUrl: keycloakJwksUrl.href,
    audience: dexAudience,
  };
  const { identityProviderConfigs } = await administrator.api.get('/v2/idps');
  const provider = identityProviderConfigs.find((entry) => entry.identityProviderId === dexIdentityProviderId);
  if (!provider) {
    await administrator.api.post('/v2/idps', { body: { identityProviderConfig: desired } });
  } else if (
    provider.issuer !== desired.issuer ||
    provider.jwksUrl !== desired.jwksUrl ||
    provider.audience !== desired.audience ||
    provider.isDeactivated === true
  ) {
    throw new Error('The participant identity provider does not match the DEX realm');
  }
}

/** Signs in once and returns a client for Keycloak's realm administration API. */
export async function keycloakAdmin() {
  const admin = await fetch(`${keycloakInternalUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: requireEnv('KEYCLOAK_ADMIN'),
      password: requireEnv('KEYCLOAK_ADMIN_PASSWORD'),
    }),
  });
  if (!admin.ok) throw new Error(`Keycloak bootstrap authentication failed (HTTP ${String(admin.status)})`);
  const { access_token: token } = (await admin.json()) as { access_token: string };
  return async <T = undefined>(realm: string, path: string, body?: object, method = 'POST'): Promise<T> => {
    const response = await fetch(`${keycloakInternalUrl}/admin/realms/${encodeURIComponent(realm)}/${path}`, {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      ...(body ? { method, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw new Error(`Keycloak identity ${body ? 'setup' : 'lookup'} failed (HTTP ${String(response.status)})`);
    return (response.status === 201 || response.status === 204 ? undefined : await response.json()) as T;
  };
}

type KeycloakAdmin = Awaited<ReturnType<typeof keycloakAdmin>>;

const machinePolicy = {
  enabled: true,
  protocol: 'openid-connect',
  clientAuthenticatorType: 'client-secret',
  publicClient: false,
  fullScopeAllowed: false,
  serviceAccountsEnabled: true,
  standardFlowEnabled: false,
  implicitFlowEnabled: false,
  directAccessGrantsEnabled: false,
};

export const ledgerAudienceMapper = {
  name: 'ledger-audience',
  protocol: 'openid-connect',
  protocolMapper: 'oidc-audience-mapper',
  config: { 'included.custom.audience': dexAudience, 'access.token.claim': 'true' },
};

/** Finds the client's enabled service account, optionally creating it when missing. */
async function machineClient(
  admin: KeycloakAdmin,
  realm: string,
  clientId: string,
  create?: {
    defaultClientScopes: string[];
    secret?: string;
    protocolMappers?: (typeof ledgerAudienceMapper)[];
  },
) {
  const query = `clients?${new URLSearchParams({ clientId }).toString()}`;
  type KeycloakClient = Record<string, unknown> & { id: string };
  let clients = await admin<KeycloakClient[]>(realm, query);
  if (!clients.length) {
    if (!create) throw new Error(`The ${realm} realm is missing its declared client ${clientId}`);
    await admin(realm, 'clients', {
      ...machinePolicy,
      clientId,
      ...create,
      optionalClientScopes: [],
    });
    clients = await admin<KeycloakClient[]>(realm, query);
  }
  const client = clients.length === 1 ? clients[0] : undefined;
  if (
    client?.clientId !== clientId ||
    Object.entries(machinePolicy).some(([field, expected]) => client[field] !== expected)
  ) {
    throw new Error(`Unexpected authentication or grant settings for Keycloak client ${clientId}`);
  }
  const path = `clients/${encodeURIComponent(client.id)}`;
  const user = await admin<{ id: string; enabled?: boolean }>(realm, `${path}/service-account-user`);
  if (user.enabled !== true) throw new Error(`The Keycloak service account for ${clientId} is disabled`);
  return { realm, clientId, path, userId: user.id };
}

/** Checks that the expected realm issued this token for the service account, client and audience. */
async function verifyServiceToken(
  client: Awaited<ReturnType<typeof machineClient>>,
  token: string,
  issuer: string,
  audience: string,
) {
  const keys = new URL(
    `${keycloakInternalUrl}/realms/${encodeURIComponent(client.realm)}/protocol/openid-connect/certs`,
  );
  const { payload } = await jwtVerify(token, createRemoteJWKSet(keys), {
    issuer,
    audience,
    subject: client.userId,
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
  });
  if (payload.azp !== client.clientId)
    throw new Error(`Keycloak returned a token for a different client than ${client.clientId}`);
}

/** Sets the configured password only after verifying that the login belongs to the expected demo subject. */
export async function ensureDemoLogin(
  admin: KeycloakAdmin,
  login: { id: string; username: string; email: string; firstName: string; lastName: string; emailVerified?: boolean },
  password: string,
) {
  await admin(dexIdentityProviderId, 'partialImport', {
    ifResourceExists: 'SKIP',
    users: [{ ...login, enabled: true }],
  });
  const query = new URLSearchParams({ username: login.username, exact: 'true' });
  const matches = await admin<Record<string, unknown>[]>(dexIdentityProviderId, `users?${query.toString()}`);
  const user = matches.length === 1 ? matches[0] : undefined;
  if (
    user?.id !== login.id ||
    user.username !== login.username ||
    user.email !== login.email ||
    user.enabled !== true ||
    user.serviceAccountClientId != null
  ) {
    throw new Error(`The Keycloak login ${login.username} does not match its active demo identity`);
  }
  const credential = { type: 'password', value: password, temporary: false };
  await admin(dexIdentityProviderId, `users/${encodeURIComponent(login.id)}/reset-password`, credential, 'PUT');
}

type ServiceCredentials = Parameters<typeof createServiceTokens>[0];

async function loadServiceApi(client: Awaited<ReturnType<typeof machineClient>>, credentials: ServiceCredentials) {
  const token = await createServiceTokens(credentials).getAccessToken();
  await verifyServiceToken(client, token, keycloakIssuer, dexAudience);
  return createLedgerForCaller(ledgerApiUrl, token);
}

/** Checks that the realm's declared operator client is the configured service identity, and returns its Ledger API access. */
async function operatorService(admin: KeycloakAdmin): Promise<LedgerApi> {
  const client = await machineClient(admin, dexIdentityProviderId, operatorCredentials.clientId);
  if (client.userId !== operatorCredentials.userId)
    throw new Error('The operator client has a different service account than DEX_OPERATOR_USER_ID');
  return loadServiceApi(client, operatorCredentials);
}

export function walletProvisionerCredentials() {
  const clientId = requireEnv('DEX_PROVISIONER_CLIENT_ID');
  const clientSecretEnv = 'DEX_PROVISIONER_CLIENT_SECRET';
  const clientSecret = requireEnv(clientSecretEnv);
  if (clientId === operatorCredentials.clientId || clientSecret === operatorCredentials.clientSecret) {
    throw new Error('The wallet provisioner requires its own Keycloak client and secret');
  }
  return { configUrl: operatorCredentials.configUrl, clientId, clientSecret, clientSecretEnv };
}

function ensureDemoClient(admin: KeycloakAdmin, credentials: ServiceCredentials) {
  return machineClient(admin, dexIdentityProviderId, credentials.clientId, {
    defaultClientScopes: ['basic'],
    secret: credentials.clientSecret,
    protocolMappers: [ledgerAudienceMapper],
  });
}

async function ensureWalletProvisioner(administrator: Ledger, admin: KeycloakAdmin, reservedUsers: readonly string[]) {
  const credentials = walletProvisionerCredentials();
  const client = await ensureDemoClient(admin, credentials);
  if (reservedUsers.includes(client.userId)) throw new Error('The wallet provisioner must have its own Ledger user');
  const api = await loadServiceApi(client, credentials);
  const rights = [{ kind: { IdentityProviderAdmin: { value: {} } } }];
  await ensureServiceUserRights(administrator, api, client.userId, rights);
}

/** Authenticates the seeder so bootstrap can revoke any rights left by an interrupted run. */
export async function connectSeeder(administrator: Ledger) {
  const admin = await keycloakAdmin();
  const realm = 'AppProvider';
  const client = await machineClient(admin, realm, 'dex-demo-seeder', {
    defaultClientScopes: ['basic', 'audience_canton_network'],
  });
  if (
    [requireEnv('DEX_DEMO_OPERATOR_SUBJECT'), operatorCredentials.userId, administrator.identity.userId].includes(
      client.userId,
    )
  ) {
    throw new Error('The demo seeder must have its own Ledger user');
  }
  const secret = await admin<{ value: string }>(realm, `${client.path}/client-secret`);
  const credentials = {
    configUrl: appProviderDiscoveryUrl,
    clientId: client.clientId,
    clientSecret: secret.value,
    userId: client.userId,
  };
  await verifyServiceToken(
    client,
    await createServiceTokens(credentials).getAccessToken(),
    new URL(realm, keycloakIssuer).href,
    requireEnv('AUTH_APP_PROVIDER_AUDIENCE'),
  );
  return { admin, seeder: new Ledger(ledgerApiUrl, credentials) };
}

/** Provisions the service identities and binds the imported browser account to the venue operator. */
export async function provisionIdentities(
  administrator: Ledger,
  db: Db,
  operator: string,
  dvv: string,
  { admin, seeder }: Awaited<ReturnType<typeof connectSeeder>>,
): Promise<void> {
  await clearSeederRights(administrator, seeder.identity.userId, [operator, dvv]);
  const subject = requireEnv('DEX_DEMO_OPERATOR_SUBJECT');
  const username = requireEnv('DEX_DEMO_OPERATOR_USERNAME').trim().toLowerCase();
  const operatorApi = await operatorService(admin);
  const principals = [subject, operatorCredentials.userId, administrator.identity.userId, seeder.identity.userId];
  if (new Set(principals).size !== principals.length)
    throw new Error('The demo requires separate browser and service identities');
  await ensureDemoLogin(
    admin,
    {
      id: subject,
      username,
      email: requireEnv('DEX_DEMO_OPERATOR_EMAIL').trim().toLowerCase(),
      firstName: 'Venue',
      lastName: 'Operator',
    },
    requireEnv('DEX_DEMO_OPERATOR_PASSWORD'),
  );
  await ensureIdentityProvider(administrator);
  if (process.env.WALLET_CLIENT_ID) await ensureWalletProvisioner(administrator, admin, principals);
  await ensureOperatorUser(administrator, operatorApi, operator, dvv);
  await clearBrowserRights(administrator, operatorApi, subject);
  const account = await db
    .insertInto('accounts')
    .values({
      id: randomUUID(),
      issuer: keycloakIssuer,
      subject,
      display_name: username,
      role: 'OPERATOR',
      party_id: operator,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['issuer', 'subject'])
        .doUpdateSet({ role: 'OPERATOR', party_id: operator })
        .where((eb) => eb.or([eb('accounts.party_id', 'is', null), eb('accounts.party_id', '=', operator)])),
    )
    .returning('id')
    .executeTakeFirst();
  if (!account) throw new Error('The operator login is already bound to a different party');
  if (!dvvCredentials) return;

  const id = requireEnv('DEX_DEMO_DVV_SUBJECT');
  const password = requireEnv('DEX_DEMO_DVV_PASSWORD');
  if (
    dvvCredentials.clientId === process.env.WALLET_CLIENT_ID ||
    dvvCredentials.clientId === process.env.DEX_PROVISIONER_CLIENT_ID ||
    dvvCredentials.clientSecret === process.env.DEX_PROVISIONER_CLIENT_SECRET ||
    dvvCredentials.clientSecret === password
  )
    throw new Error('The DVV service requires its own Keycloak client and secret');
  const client = await ensureDemoClient(admin, dvvCredentials);
  if (principals.includes(id) || principals.includes(client.userId) || id === client.userId)
    throw new Error('The DVV requires separate browser and service identities');
  if ((await listBrowserRights(operatorApi, id)).length) throw new Error('The DVV login must have no Ledger rights');
  const api = await loadServiceApi(client, dvvCredentials);
  await db.transaction().execute(async (tx) => {
    const dvvRow = { issuer: keycloakIssuer, subject: id, role: 'DVV', party_id: dvv, party_is_remote: false } as const;
    await tx
      .insertInto('accounts')
      .values({ id: randomUUID(), display_name: 'dvv', ...dvvRow })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    await tx
      .selectFrom('accounts')
      .select('id')
      .where((eb) => eb.and(dvvRow))
      .executeTakeFirstOrThrow(() => new Error('The DVV login does not match its local venue account'));
    await ensureDemoLogin(
      admin,
      { id, username: 'dvv', email: 'dvv@example.com', firstName: 'Venue', lastName: 'DVV' },
      password,
    );
    const rights = [{ kind: { CanActAs: { value: { party: dvv } } } }];
    await ensureServiceUserRights(administrator, api, client.userId, rights, dvv);
  });
}

/** Revokes the seeder's rights to act as the venue parties. Unexpected rights stop bootstrap for inspection. */
async function clearSeederRights(administrator: Ledger, userId: string, parties: readonly string[]): Promise<void> {
  const user = await (await administrator.loadSdk()).user.create({ userId, primaryParty: '', userRights: {} });
  if (user.id !== userId || user.primaryParty || user.isDeactivated === true || user.identityProviderId) {
    throw new Error('The seed service user must be active in the default identity provider without a primary party');
  }
  const rights = await listUserRights(administrator.api, userId);
  const allowed = parties.map((party) => ({ kind: { CanActAs: { value: { party } } } }));
  if (rights.some((right) => !allowed.some((entry) => isDeepStrictEqual(entry, right)))) {
    throw new Error('The seed service has rights outside the demo venue');
  }
  await revokeRights(administrator, administrator.api, '', userId, rights);
}

function listBrowserRights(scoped: LedgerApi, subject: string) {
  return listUserRights(scoped, subject).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'USER_NOT_FOUND') return [];
    throw error;
  });
}

/** Removes any Ledger API rights held by the demo operator's browser login. A missing ledger user needs no cleanup. */
async function clearBrowserRights(administrator: Ledger, scoped: LedgerApi, subject: string): Promise<void> {
  const rights = await listBrowserRights(scoped, subject);
  await revokeRights(administrator, scoped, dexIdentityProviderId, subject, rights);
}

/** Revokes the listed rights and checks that the user has none left. */
async function revokeRights(
  administrator: Ledger,
  reader: LedgerApi,
  identityProviderId: string,
  userId: string,
  rights: Awaited<ReturnType<typeof listUserRights>>,
): Promise<void> {
  if (!rights.length) return;
  await administrator.api.patch('/v2/users/{user-id}/rights', {
    path: { 'user-id': userId },
    body: { userId, identityProviderId, rights },
  });
  if ((await listUserRights(reader, userId)).length)
    throw new Error('The account still has Ledger API rights after revocation');
}
