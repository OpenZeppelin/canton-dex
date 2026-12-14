import { createRemoteJWKSet } from 'jose';
import { startDepositPolling } from './deposits/deposit-polling.js';
import { startWithdrawalPolling } from './withdrawals/withdrawal-polling.js';
import { faucetLedger } from './faucet/faucet-ledger.js';
import { externalParties } from './onboarding/external-parties.js';
import { onboardingLedger } from './onboarding/onboarding-ledger.js';
import { loadOperatorPools, listTraderPools } from './venue/pools.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, requirePort } from './platform/config.js';
import { createDatabase, ensureSchema } from './platform/database.js';
import { createApp } from './platform/server.js';
import { startSwapDiscovery } from './swaps/discovery.js';

function createBackendDatabase() {
  return createDatabase(databaseConfig, (error) => {
    console.error('Database connection failed', error);
  });
}

const db = createBackendDatabase();
await ensureSchema(db);
const app = await createApp({
  db,
  parties: externalParties,
  ledger: onboardingLedger,
  faucet: faucetLedger,
  loadOperatorPools: (operator) => loadOperatorPools(db, operator),
  listTraderPools: (trader) => listTraderPools(db, trader),
  issuer: keycloakIssuer,
  jwks: createRemoteJWKSet(keycloakJwksUrl),
});

const settlementDb = createBackendDatabase();
const requestPolling = [startDepositPolling, startWithdrawalPolling].map((start) =>
  start({ db, settlementDb, log: app.log }),
);
const stopSwapDiscovery = startSwapDiscovery(db, (err) => {
  app.log.error({ err }, 'Swap reconciliation failed');
});
app.addHook('preClose', async () => {
  await Promise.all([...requestPolling.map((polling) => polling.stop()), stopSwapDiscovery()]);
  await settlementDb.destroy();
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
