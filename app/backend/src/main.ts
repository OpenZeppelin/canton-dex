import { createRemoteJWKSet } from 'jose';
import { CantonExternalParties } from './canton/external-parties.js';
import { onboardingLedger } from './canton/onboarding-ledger.js';
import { operatorPools } from './canton/pools.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, port } from './platform/config.js';
import { createDatabase } from './platform/database.js';
import { createApp } from './platform/server.js';

const db = createDatabase(databaseConfig, (error) => { console.error('Database connection failed', error); });
const app = await createApp({
  db,
  parties: new CantonExternalParties(),
  issuance: onboardingLedger,
  operatorPools: (caller) => operatorPools(db, caller),
  issuer: keycloakIssuer,
  keys: createRemoteJWKSet(keycloakJwksUrl),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => { void app.close(); });
}

try {
  await app.listen({ host: backendHost, port: port('BACKEND_INTERNAL_PORT') });
} catch (error) {
  await app.close();
  throw error;
}
