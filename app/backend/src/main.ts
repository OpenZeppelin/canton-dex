import { createRemoteJWKSet } from 'jose';
import { faucetLedger } from './faucet/faucet-ledger.js';
import { externalParties } from './onboarding/external-parties.js';
import { onboardingLedger } from './onboarding/onboarding-ledger.js';
import { loadOperatorPools, loadTraderPools } from './venue/pools.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, requirePort } from './platform/config.js';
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
  loadOperatorPools: (operator) => loadOperatorPools(db, operator),
  loadTraderPools: (trader) => loadTraderPools(db, trader),
  issuer: keycloakIssuer,
  jwks: createRemoteJWKSet(keycloakJwksUrl),
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    void app.close();
  });
}

try {
  await app.listen({ host: backendHost, port: requirePort('BACKEND_INTERNAL_PORT') });
} catch (error) {
  await app.close();
  throw error;
}
