import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import { sql } from 'kysely';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { isDeepStrictEqual } from 'node:util';
import type { V3_6Provider as Ops } from '@canton-network/core-ledger-client-types';
import { array, Ledger, ledgerForCaller, object } from '../canton/ledger.js';
import { packages } from '../canton/packages.js';
import { ensureDexLedgerUser, provisionerToken } from '../canton/users.js';
import {
  contractDarPath, databaseConfig, dexAudience, dexIdentityProviderId, keycloakIssuer, keycloakJwksUrl,
  ledgerApiUrl, operatorCredentials, registryDarPath, required,
} from '../platform/config.js';
import { createDatabase, initializeDatabase } from '../platform/database.js';
import { ensureKeycloakIdentities } from './keycloak.js';
import { ensureOperatorUser, ensureParty, loadBootstrapIntent, recoverBootstrapRights, VenueBootstrap, withBootstrapRights } from './venue.js';

loadEnvFile(new URL('../../../docker/modules/keycloak/env/app-provider/on/oauth2.env', import.meta.url));

const db = createDatabase(databaseConfig, (error) => { console.error('Database connection failed', error); });
const administrator = new Ledger(ledgerApiUrl, {
  configUrl: operatorCredentials.configUrl,
  clientId: required('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_ID'),
  clientSecret: required('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_SECRET'),
  userId: required('AUTH_APP_PROVIDER_VALIDATOR_USER_ID'),
});

async function enableBrowserIdentities(operatorSubject: string): Promise<void> {
  const desired = {
    identityProviderId: dexIdentityProviderId, issuer: keycloakIssuer, jwksUrl: keycloakJwksUrl.href, audience: dexAudience,
  };
  const result = object(await administrator.provider.request({ method: 'ledgerApi', params: {
    requestMethod: 'get', resource: '/v2/idps',
  } }));
  const provider = array(result.identityProviderConfigs ?? []).map(object)
    .find((entry) => entry.identityProviderId === dexIdentityProviderId);
  if (!provider) {
    await administrator.provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/idps', body: { identityProviderConfig: desired },
    } });
  } else if (provider.issuer !== desired.issuer || provider.jwksUrl !== desired.jwksUrl ||
    provider.audience !== desired.audience || provider.isDeactivated === true) {
    throw new Error('The participant identity provider does not match the DEX realm');
  }
  const adminRight = { kind: { IdentityProviderAdmin: { value: {} } } };
  await ensureDexLedgerUser(administrator.provider, operatorSubject);
  await ensureKeycloakIdentities(operatorSubject);
  const token = await provisionerToken();
  const { payload } = await jwtVerify(token, createRemoteJWKSet(keycloakJwksUrl), {
    issuer: keycloakIssuer, audience: dexAudience, algorithms: ['RS256'], requiredClaims: ['sub', 'exp'],
  });
  if (!payload.sub || payload.sub === operatorSubject || payload.azp !== required('DEX_PROVISIONER_CLIENT_ID')) {
    throw new Error('Keycloak returned a different identity for the trader provisioning client');
  }
  await ensureDexLedgerUser(administrator.provider, payload.sub, [adminRight]);
  const scoped = ledgerForCaller(ledgerApiUrl, token);
  async function rightsOf(userId: string) {
    const { rights } = await scoped.request<Ops.GetV2UsersUserIdRights>({ method: 'ledgerApi', params: {
      requestMethod: 'get', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
    } });
    return rights ?? [];
  }
  if (!isDeepStrictEqual(await rightsOf(payload.sub), [adminRight])) throw new Error('Unexpected DEX provisioner rights');
  // Earlier deployments granted the browser operator CanActAs or IdentityProviderAdmin.
  const obsolete = await rightsOf(operatorSubject);
  if (obsolete.length) {
    await administrator.provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'patch', resource: '/v2/users/{user-id}/rights', path: { 'user-id': operatorSubject },
      body: { userId: operatorSubject, identityProviderId: dexIdentityProviderId, rights: obsolete },
    } });
    if ((await rightsOf(operatorSubject)).length) throw new Error('The browser operator still has Ledger API rights');
  }
}

async function bootstrap(): Promise<void> {
  await initializeDatabase(db);
  await recoverBootstrapRights(administrator, db);
  const p = await packages();
  for (const path of [contractDarPath, registryDarPath]) {
    await administrator.provider.request({
      method: 'ledgerApi', params: {
        requestMethod: 'post', resource: '/v2/packages', query: { vetAllPackages: true },
        // The generated schema types binary bodies as strings; the SDK sends these bytes unchanged.
        body: await readFile(path) as unknown as string, headers: { 'Content-Type': 'application/octet-stream' },
      },
    });
  }
  const prefix = required('PARTY_HINT');
  const operator = await ensureParty(administrator, `${prefix}-operator`);
  const dvv = await ensureParty(administrator, `${prefix}-dvv`);
  const registrar = await ensureParty(administrator, `${prefix}-registrar`);
  await ensureOperatorUser(administrator, operatorCredentials.userId, operator, dvv);
  const username = required('DEX_DEMO_OPERATOR_USERNAME');
  const subject = required('DEX_DEMO_OPERATOR_SUBJECT');
  await enableBrowserIdentities(subject);
  const account = await db.insertInto('accounts').values({
    id: randomUUID(), issuer: keycloakIssuer, subject, display_name: username, role: 'OPERATOR', party_id: operator,
  }).onConflict((conflict) => conflict.columns(['issuer', 'subject']).doUpdateSet({ role: 'OPERATOR', party_id: operator })
    .where((eb) => eb.or([eb('accounts.party_id', 'is', null), eb('accounts.party_id', '=', operator)])))
    .returning('id').executeTakeFirst();
  if (!account) throw new Error('The operator login is already bound to a different party');
  const poolId = `${prefix}:base-quote`;
  const intent = await loadBootstrapIntent(db, poolId, await administrator.ledgerEnd());
  const pool = await withBootstrapRights(administrator, db, [operator, dvv, registrar], () =>
    new VenueBootstrap(administrator, p, { operator, dvv, registrar }, intent).initialize(poolId));
  if (pool) console.log(`Venue ready: operator ${operator}, pool ${pool}`);
}

try {
  await db.connection().execute(async (connection) => {
    await sql`SELECT pg_advisory_lock(hashtext('canton-dex-bootstrap'))`.execute(connection);
    try {
      await bootstrap();
    } finally {
      await sql`SELECT pg_advisory_unlock(hashtext('canton-dex-bootstrap'))`.execute(connection);
    }
  });
} finally {
  await db.destroy();
}
