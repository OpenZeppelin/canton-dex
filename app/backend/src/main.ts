import { createRemoteJWKSet } from 'jose';
import { faucetLedger } from './faucet/faucet-ledger.js';
import { externalParties } from './onboarding/external-parties.js';
import { onboardingLedger } from './onboarding/onboarding-ledger.js';
import { loadOperatorPools, listTraderPools } from './venue/pools.js';
import { startProposalReconciliation } from './venue/proposal-reconciliation.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, requirePort } from './platform/config.js';
import { createDatabase, ensureSchema } from './platform/database.js';
import { createApp } from './platform/server.js';
import { startSwapDiscovery } from './swaps/discovery.js';
import { depositPolling } from './deposits/deposit-polling.js';
import { startSettlementPolling } from './settlements/polling.js';
import { swapPolling } from './swaps/swap-polling.js';
import { withdrawalPolling } from './withdrawals/withdrawal-polling.js';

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
const services = { db, settlementDb, log: app.log };
const stopPolling = [
  startSettlementPolling(services, [depositPolling, withdrawalPolling, swapPolling]),
  startSwapDiscovery(services),
  startProposalReconciliation(services),
];
app.addHook('preClose', async () => {
  await Promise.all(stopPolling.map((stop) => stop()));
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
