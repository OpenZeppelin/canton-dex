import { createRemoteJWKSet } from 'jose';
import { depositLedger } from './deposit-requests/deposit-ledger.js';
import { settlementLedger } from './deposit-requests/settlement-ledger.js';
import { depositSettlementStore } from './deposit-requests/store.js';
import { reconcilePendingDeposits } from './deposit-requests/workflow.js';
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
function reportReconciliationError(err: unknown, requestId?: string) {
  app.log.error({ err, requestId }, 'Deposit reconciliation failed');
}
let reconciliation: Promise<void> | undefined;

/** Polls for wallet approvals and settlements independently so a slow ledger read cannot delay the other pass. */
function pollDeposits() {
  void settlementEngine.poll();
  reconciliation ??= reconcilePendingDeposits({ db, ledger: depositLedger }, reportReconciliationError)
    .catch(reportReconciliationError)
    .finally(() => {
      reconciliation = undefined;
    });
}

const settlementTimer = setInterval(pollDeposits, settlementPollIntervalMs);
pollDeposits();
app.addHook('preClose', async () => {
  clearInterval(settlementTimer);
  await Promise.all([reconciliation, settlementEngine.drain()]);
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
