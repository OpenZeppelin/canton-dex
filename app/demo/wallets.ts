import { deepStrictEqual, partialDeepStrictEqual } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { ledgerForCaller, serviceTokens } from '../backend/src/canton/ledger.js';
import { ensureDexLedgerUser } from '../backend/src/iam/ledger-user.js';
import {
  dexAudience,
  dexIdentityProviderId as realm,
  keycloakIssuer,
  ledgerApiUrl,
  port,
  required,
} from '../backend/src/platform/config.js';
import {
  ensureDemoLogin,
  keycloakAdmin,
  ledgerAudienceMapper,
  walletProvisionerCredentials,
  walletProvisionerSecretEnv,
} from './identities.js';

const admin = await keycloakAdmin();
const provisioner = walletProvisionerCredentials();

async function walletUser(name: string) {
  const username = name.trim().toLowerCase();
  if (!username) throw new Error('The wallet username is empty');
  // Keycloak subjects are admin-assigned. A matching username alone must never authorize a password reset.
  const id = createHash('sha256').update(`canton-dex/demo/wallet/${username}`).digest('hex').slice(0, 32);
  await ensureDemoLogin(
    admin,
    {
      id,
      username,
      email: `${username}@example.test`,
      emailVerified: true,
      firstName: 'Wallet',
      lastName: 'Trader',
    },
    required('WALLET_USER_PASSWORD'),
  );
  const token = await serviceTokens(provisioner).getAccessToken();
  await ensureDexLedgerUser(ledgerForCaller(ledgerApiUrl, token), id, { preservePrimaryParty: true });
  console.log(`Wallet user ${username} is available on the venue participant`);
}

async function walletClient(publicClient: string, publicUrl: string) {
  const callback = process.env.WALLET_EXTENSION_CALLBACK;
  const redirectUris = [`${publicUrl}/callback/`, ...(callback ? [callback] : [])];
  const policy = {
    clientId: publicClient,
    publicClient: true,
    enabled: true,
    protocol: 'openid-connect',
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    attributes: { 'pkce.code.challenge.method': 'S256', 'canton-dex.localnet.wallet': 'true' },
    webOrigins: ['+'],
    protocolMappers: [ledgerAudienceMapper],
  };
  const found = await admin<(Record<string, unknown> & { id: string })[]>(
    realm,
    `clients?${new URLSearchParams({ clientId: publicClient }).toString()}`,
  );
  const [client] = found;
  if (!client) {
    await admin(realm, 'clients', { ...policy, redirectUris });
    return;
  }

  const mismatch = new Error(
    `Keycloak client ${publicClient} already exists with a different purpose or security policy. Choose a dedicated WALLET_CLIENT_ID.`,
  );
  partialDeepStrictEqual(client, policy, mismatch);
  deepStrictEqual(client.webOrigins, policy.webOrigins, mismatch);
  if (!isDeepStrictEqual(client.redirectUris, redirectUris)) {
    await admin(realm, `clients/${encodeURIComponent(client.id)}`, { ...client, redirectUris }, 'PUT');
  }
}

async function setup() {
  const publicClient = required('WALLET_CLIENT_ID');
  const gatewayPort = port('WALLET_GATEWAY_PORT');
  const publicUrl = `http://localhost:${String(gatewayPort)}`;
  await walletClient(publicClient, publicUrl);
  const sqlite = (name: string) => ({ connection: { type: 'sqlite', database: `/home/nonroot/${name}.sqlite` } });
  const webPort = port('DEX_WEB_PORT');
  await writeFile(
    '/config/gateway.json',
    JSON.stringify({
      kernel: { id: 'localnet', clientType: 'remote', publicUrl },
      server: {
        port: gatewayPort,
        allowedOrigins: [publicUrl, `http://localhost:${String(webPort)}`, `http://127.0.0.1:${String(webPort)}`],
      },
      logging: { level: 'warn', format: 'json' },
      store: sqlite('wallets'),
      signingStore: sqlite('keys'),
      signingProviders: { walletKernel: {}, participant: {} },
      hashingScheme: { version: 'HASHING_SCHEME_VERSION_V2' },
      idps: [
        {
          id: realm,
          type: 'oauth',
          issuer: keycloakIssuer,
          configUrl: `${keycloakIssuer}/.well-known/openid-configuration`,
        },
      ],
      networks: [
        {
          id: 'canton:venue',
          name: 'Venue',
          description: 'Venue participant',
          ledgerApi: { baseUrl: ledgerApiUrl },
          identityProviderId: realm,
          auth: { method: 'authorization_code', clientId: publicClient, audience: dexAudience, scope: 'openid' },
          adminAuth: {
            method: 'client_credentials',
            clientId: provisioner.clientId,
            clientSecretEnv: walletProvisionerSecretEnv,
            audience: dexAudience,
            scope: 'openid',
          },
        },
      ],
    }),
  );
  await walletUser('wallet-venue');
}

if (process.argv[2]) await walletUser(process.argv[2]);
else await setup();
