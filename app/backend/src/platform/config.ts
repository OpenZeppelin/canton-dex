import { existsSync, readFileSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { PoolProposalOptions } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

const DEFAULT_BACKEND_HOST = '127.0.0.1';
const appDirectory = new URL('../../../', import.meta.url);

for (const file of ['.env.local', '.env', '.env.example']) {
  const path = new URL(file, appDirectory);
  if (existsSync(path)) loadEnvFile(path);
}

/** Reads an environment variable. The error names the variable if its value is missing or empty. */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Reads a TCP port from the environment. Zero lets the OS choose a free port. */
export function requirePort(name: string): number {
  const value = Number(requireEnv(name));
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`${name} must be a port number between 0 and 65535`);
  }
  return value;
}

export const backendHost = process.env.BACKEND_HOST || DEFAULT_BACKEND_HOST;
export const ledgerApiUrl =
  process.env.DEX_LEDGER_API_URL ?? `http://127.0.0.1:${String(requirePort('APP_PROVIDER_LEDGER_PORT'))}`;
const ledgerApi = new URL(ledgerApiUrl);
if (!['http:', 'https:'].includes(ledgerApi.protocol) || ledgerApi.username || ledgerApi.password) {
  throw new Error('DEX_LEDGER_API_URL must be an HTTP(S) URL without credentials');
}

/** Resolves the topology reader's address when an application needs to check party hosting. */
export function getTopologyReadEndpoint(): string {
  return process.env.DEX_TOPOLOGY_READ_ENDPOINT ?? `127.0.0.1:${String(requirePort('DEX_TOPOLOGY_READ_PORT'))}`;
}

export const databaseConfig = {
  host: process.env.DEX_DATABASE_HOST ?? DEFAULT_BACKEND_HOST,
  port: requirePort('DEX_DATABASE_PORT'),
  database: requireEnv('DEX_DATABASE_NAME'),
  user: requireEnv('DEX_DATABASE_USER'),
  password: requireEnv('DEX_DATABASE_PASSWORD'),
};

export const dexIdentityProviderId = requireEnv('KEYCLOAK_REALM');
export const dexAudience = 'backend';
const keycloakPort = requirePort('KEYCLOAK_PORT');
const publicKeycloakUrl = `http://keycloak.localhost:${String(keycloakPort)}`;
export const keycloakInternalUrl = process.env.DEX_KEYCLOAK_URL ?? `http://127.0.0.1:${String(keycloakPort)}`;
export const keycloakIssuer = process.env.DEX_KEYCLOAK_ISSUER ?? `${publicKeycloakUrl}/realms/${dexIdentityProviderId}`;
export const keycloakJwksUrl = new URL(
  `${keycloakInternalUrl}/realms/${dexIdentityProviderId}/protocol/openid-connect/certs`,
);
/** The venue's one service identity: it signs as the operator, reads as the DVV and manages the DEX realm's Ledger API users. */
export const operatorCredentials = {
  configUrl: new URL(`${keycloakInternalUrl}/realms/${dexIdentityProviderId}/.well-known/openid-configuration`),
  userId: requireEnv('DEX_OPERATOR_USER_ID'),
  clientId: requireEnv('DEX_OPERATOR_CLIENT_ID'),
  clientSecret: requireEnv('DEX_OPERATOR_CLIENT_SECRET'),
};
const dvvClientId = process.env.DEX_DVV_CLIENT_ID;
const dvvSecret = process.env.DEX_DVV_CLIENT_SECRET;
export const dvvCredentials =
  dvvClientId && dvvSecret
    ? { configUrl: operatorCredentials.configUrl, clientId: dvvClientId, clientSecret: dvvSecret }
    : undefined;
if (dvvCredentials && (dvvClientId === operatorCredentials.clientId || dvvSecret === operatorCredentials.clientSecret))
  throw new Error('The DVV requires its own Keycloak client and secret');
/** The logical ID of this network's Global Synchronizer. Unset, the venue uses the one its participant is connected to. */
export const configuredSynchronizerId = process.env.DEX_SYNCHRONIZER_ID || undefined;

const reserveInstrumentsFile = process.env.DEX_RESERVE_INSTRUMENTS_FILE;
const instruments: unknown = reserveInstrumentsFile
  ? JSON.parse(readFileSync(new URL(reserveInstrumentsFile, appDirectory), 'utf8'))
  : [];
Value.Assert(Type.Array(Type.Omit(PoolProposalOptions.properties.tokens.items, ['admin'])), instruments);
export const reserveInstruments: ReadonlyMap<string, number> = new Map(
  instruments.map(({ id, decimals }) => [id, decimals]),
);

export const contractDarPath = fileURLToPath(new URL(requireEnv('DEX_CONTRACT_DAR'), appDirectory));
/** Set on development networks only. Without it the venue has no test-token faucet. */
export const faucetDarPath =
  process.env.DEX_FAUCET_DAR && fileURLToPath(new URL(process.env.DEX_FAUCET_DAR, appDirectory));
