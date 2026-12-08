import { createRemoteJWKSet } from 'jose';
import { settlementLedger } from './deposit-requests/settlement-ledger.js';
import { depositSettlementStore } from './deposit-requests/store.js';
import { createSettlementEngine } from './settlements/settlement-engine.js';
import { faucetLedger } from './faucet/faucet-ledger.js';
import { externalParties } from './onboarding/external-parties.js';
import { onboardingLedger } from './onboarding/onboarding-ledger.js';
import { loadOperatorPools, listTraderPools } from './venue/pools.js';
import { backendHost, databaseConfig, keycloakIssuer, keycloakJwksUrl, requirePort } from './platform/config.js';
import { createDatabase } from './platform/database.js';
import { createApp } from './platform/server.js';

function createBackendDatabase() {
  return createDatabase(databaseConfig, (error) => {
    console.error('Database connection failed', error);
  });
}

const db = createBackendDatabase();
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

// Settlement holds a connection per active pool while Canton processes its command.
const settlementDb = createBackendDatabase();
const settlementEngine = createSettlementEngine(settlementDb, depositSettlementStore, settlementLedger, (err) => {
  app.log.error({ err }, 'Deposit settlement failed');
});
const settlementPollIntervalMs = 1_000;
const settlementTimer = setInterval(() => void settlementEngine.poll(), settlementPollIntervalMs);
void settlementEngine.poll();
app.addHook('preClose', async () => {
  clearInterval(settlementTimer);
  await settlementEngine.drain();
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
