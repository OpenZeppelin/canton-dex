import { createRemoteJWKSet } from 'jose';
import { faucetLedger } from './faucet/faucet-ledger.js';
import { externalParties } from './onboarding/external-parties.js';
import { onboardingLedger } from './onboarding/onboarding-ledger.js';
import { operatorPools, traderPools } from './venue/pools.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, port } from './platform/config.js';
import { createDatabase } from './platform/database.js';
import { createApp } from './platform/server.js';

const db = createDatabase(databaseConfig, (error) => {
  console.error('Database connection failed', error);
});
const app = await createApp({
  db,
  parties: externalParties,
  ledger: onboardingLedger,
  faucet: faucetLedger,
  operatorPools: (operator) => operatorPools(db, operator),
  traderPools: (trader) => traderPools(db, trader),
  issuer: keycloakIssuer,
  jwks: createRemoteJWKSet(keycloakJwksUrl),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void app.close();
  });
}

try {
  await app.listen({ host: backendHost, port: port('BACKEND_INTERNAL_PORT') });
} catch (error) {
  await app.close();
  throw error;
}
