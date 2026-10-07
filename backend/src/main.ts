/**
 * Composes the Fastify API, module dependencies and background workers.
 *
 * @remarks
 * Registers authentication and domain routes. Each operator context has a fixed ledger identity.
 * Automatic settlement runs in this process without passing through HTTP routing.
 *
 * @packageDocumentation
 */
import type { FastifyRequest } from 'fastify';
import { Mutex } from 'async-mutex';
import { createRemoteJWKSet } from 'jose';
import { fixtureParty } from './bootstrap/fixtures.js';
import { SqlFixtureStore } from './bootstrap/fixture-store.js';
import { registerActivityRoutes } from './activity/routes.js';
import { CantonExternalParties } from './canton/external-parties.js';
import { CantonCancellationLedger } from './canton/cancellation-ledger.js';
import { ServiceCredentials } from './canton/credentials.js';
import { LedgerHttp } from './canton/http.js';
import { InteractiveTransactions } from './canton/interactive.js';
import { Ledger, ledgerReady } from './canton/ledger.js';
import { CantonRequestLedger } from './canton/request-ledger.js';
import { CantonOnboardingLedger } from './canton/onboarding-ledger.js';
import { OperatorCommands } from './canton/operator-commands.js';
import { configuredOperatorLedgers } from './canton/operator-identities.js';
import { CantonOperatorSuccession, currentOperatorParty } from './canton/operator-succession.js';
import { CantonPoolAuthority, CantonPoolLedger } from './canton/pool-ledger.js';
import { CantonPoolAccess } from './canton/pool-access.js';
import { CantonPools } from './canton/pools.js';
import { CantonSettlementLedger } from './canton/settlement-ledger.js';
import { TestTokenFixture } from './canton/test-tokens.js';
import { DEX_PACKAGE_ID } from './canton/packages.js';
import { CantonTokenLedger } from './canton/token-ledger.js';
import { CantonTokenRegistry } from './canton/token-registry.js';
import { DEMO_PARTIES } from './demo/parties.js';
import { registerGovernanceRoutes } from './governance/routes.js';
import { GovernanceStore } from './governance/store.js';
import { GovernanceWorkflow } from './governance/workflow.js';
import { PoolAccessWorkflow } from './governance/access.js';
import { PoolAccessStore } from './governance/access-store.js';
import { registerPoolAccessRoutes } from './governance/access-routes.js';
import { accountParty, authenticate } from './iam/accounts.js';
import { deny, registerAuthentication } from './iam/authentication.js';
import { registerIamRoutes } from './iam/routes.js';
import { registerLiquidityRoutes } from './liquidity/routes.js';
import { LiquidityWorkflow } from './liquidity/workflow.js';
import { registerOnboardingRoutes } from './onboarding/routes.js';
import { OnboardingStore } from './onboarding/store.js';
import { OnboardingWorkflow } from './onboarding/workflow.js';
import { OperatorCommandStore } from './operations/commands.js';
import { WalletRequestStore } from './operations/requests.js';
import { WalletWorkflow } from './operations/wallet-workflow.js';
import { loadConfig } from './platform/config.js';
import { createDatabase, databaseReady, requireSchema } from './platform/database.js';
import { registerHealth } from './platform/health.js';
import { createServer } from './platform/server.js';
import { startWorker } from './platform/worker.js';
import { registerPoolAuthorityRoutes, registerPoolRoutes } from './pools/routes.js';
import { PoolAuthorityWorkflow } from './pools/authority.js';
import { PoolStore } from './pools/store.js';
import { PoolWorkflow } from './pools/workflow.js';
import { registerSettlementRoutes } from './settlements/routes.js';
import { SettlementStore } from './settlements/store.js';
import { SettlementWorkflow } from './settlements/workflow.js';
import { CancellationWorkflow } from './settlements/cancellation.js';
import { registerSwapRoutes } from './swaps/routes.js';
import { SwapWorkflow } from './swaps/workflow.js';
import { TokenRegistryStore } from './tokens/registry-store.js';
import { registerTokenRoutes } from './tokens/routes.js';
import { TokenStore } from './tokens/store.js';
import { TokenWorkflow } from './tokens/workflow.js';

/** The API port, which Compose publishes and health-checks. */
const HTTP_PORT = 8080;
/** The graceful-shutdown limit for active requests. */
const SHUTDOWN_TIMEOUT_MS = 30_000;
/** The fixed delay between two runs of a reconciliation loop. */
const RECONCILE_DELAY_MS = 3_000;

const config = loadConfig(process.env);
const app = createServer();
const db = createDatabase(config.database, (error) => {
  app.log.warn({ err: error }, 'Idle PostgreSQL connection failed');
});
await requireSchema(db);

const http = new LedgerHttp(config.ledgerApiUrl);
const operator = Ledger.service(http, new ServiceCredentials(config.ledgerTokenUrl, config.operator));
const parties = new CantonExternalParties(http, config.identityProviderId, config.issuer, app.log);
const onboardingStore = new OnboardingStore(db, parties, DEX_PACKAGE_ID);
const registry = new TokenRegistryStore(db);
const tokenRegistry = new CantonTokenRegistry(registry);
const poolStore = new PoolStore(db);
const tokenStore = new TokenStore(db);
const commandStore = new OperatorCommandStore(db);
const interactive = new InteractiveTransactions(http);
const settlementStore = new SettlementStore(db, config.settlementMaxBatchSize);
const requestStore = new WalletRequestStore(db, config.settlementMaxBatchSize);

/** A request keeps this identity and its workflows until it completes, including across handover. */
function createOperations(ledger: Ledger, operatorParty: string) {
  const pools = new PoolWorkflow(poolStore, new CantonPoolLedger(ledger, registry, tokenRegistry), registry, app.log);
  const commands = new OperatorCommands(ledger, commandStore, app.log);
  const tokens = new TokenWorkflow(
    tokenStore,
    new CantonTokenLedger(ledger, interactive, tokenStore, registry, commands, app.log, issuerLedger),
    app.log,
  );
  const cantonPools = new CantonPools(ledger, poolStore, tokenRegistry);
  const requestLedger = new CantonRequestLedger(ledger, cantonPools, poolStore, tokenStore, interactive, tokenRegistry);
  const requests = new WalletWorkflow(requestStore, requestLedger, poolStore, app.log);
  const swaps = new SwapWorkflow(requests);
  const liquidity = new LiquidityWorkflow(requests);
  const settlements = new SettlementWorkflow(
    settlementStore,
    new CantonSettlementLedger(ledger, cantonPools, commands, tokenRegistry, requestLedger),
    app.log,
  );
  const cancellations = new CancellationWorkflow(
    settlementStore,
    new CantonCancellationLedger(ledger, poolStore, commands),
    app.log,
  );
  return { ledger, operatorParty, pools, tokens, requests, swaps, liquidity, settlements, cancellations };
}

type Operations = ReturnType<typeof createOperations>;

async function fixtureLedger(name: string, clientSecret: string): Promise<Ledger> {
  const fixture = await fixtureParty(db, name);
  const ledger = Ledger.service(
    http,
    new ServiceCredentials(config.ledgerTokenUrl, {
      userId: fixture.userId,
      clientId: fixture.clientId,
      clientSecret,
    }),
  );
  if ((await ledger.primaryParty()) !== fixture.party)
    throw new Error('Fixture ledger identity differs from its party');
  return ledger;
}

const [dvvLedger, operatorLedgers, issuerLedger, initialOperator] = await Promise.all([
  fixtureLedger(DEMO_PARTIES.dvv.name, config.dvvClientSecret),
  configuredOperatorLedgers(http, config.ledgerTokenUrl, operator, config.operatorIdentities),
  fixtureLedger(DEMO_PARTIES.issuer.name, config.tokenIssuerClientSecret),
  operator.primaryParty(),
]);
// An approval and its recovery retain the reviewer, even after another operator takes over.
const onboarding = new OnboardingWorkflow(
  onboardingStore,
  async (reviewer) => {
    const party = await accountParty(db, reviewer);
    const ledger = party === null ? undefined : operatorLedgers.get(party);
    if (!ledger) throw new Error('The onboarding reviewer has no configured operator identity');
    return new CantonOnboardingLedger(ledger);
  },
  parties,
  app.log,
);
let currentOperations = createOperations(operator, initialOperator);
const dvv = await poolStore.dvv();
if ((await dvvLedger.primaryParty()) !== dvv) throw new Error('DVV identity differs from the venue authority');
const poolAuthority = new PoolAuthorityWorkflow(
  poolStore,
  new CantonPoolAuthority(dvvLedger, registry, tokenRegistry),
  app.log,
);

const operatorChange = new Mutex();
let operatorReady = false;
function refreshOperator(): Promise<void> {
  return operatorChange.runExclusive(async () => {
    const party = await currentOperatorParty(dvvLedger, dvv, currentOperations.operatorParty);
    if (operatorReady && party === currentOperations.operatorParty) return;
    operatorReady = false;
    const ledger = operatorLedgers.get(party);
    if (!ledger) throw new Error('Current pool operator has no configured service identity');
    const fixture = await TestTokenFixture.create(new SqlFixtureStore(db), issuerLedger, dvvLedger, ledger);
    await fixture.prepareOperator();
    const next = createOperations(ledger, party);
    await next.pools.pools();
    currentOperations = next;
    operatorReady = true;
    app.log.info({ operator: party }, 'Active operator changed');
  });
}
await refreshOperator();

const governance = new GovernanceWorkflow(
  new GovernanceStore(db),
  dvv,
  new CantonOperatorSuccession(dvvLedger, dvv),
  new Map([...operatorLedgers].map(([party, ledger]) => [party, new CantonOperatorSuccession(ledger, dvv)])),
  () => currentOperations.operatorParty,
  refreshOperator,
);

const poolAccess = new PoolAccessWorkflow(
  new PoolAccessStore(db, DEX_PACKAGE_ID),
  new CantonPoolAccess(dvvLedger, dvv, operatorLedgers, new OperatorCommandStore(db), app.log),
  () => currentOperations.operatorParty,
  app.log,
);

const requests = new WeakMap<FastifyRequest, Operations>();
app.addHook('onRequest', (request, _reply, done) => {
  requests.set(request, currentOperations);
  done();
});
function operations(request: FastifyRequest): Operations {
  const captured = requests.get(request);
  if (!captured) throw new Error('Request has no operator context');
  return captured;
}

registerAuthentication(app, {
  issuer: config.issuer,
  keys: createRemoteJWKSet(config.jwkSetUri),
  authenticate: (issuer, subject, name) => authenticate(db, issuer, subject, name),
  isCurrentOperator: async (request, account) => {
    const party = operations(request).operatorParty;
    if (!operatorReady || (await accountParty(db, account.id)) !== party) return false;
    return (await currentOperatorParty(dvvLedger, dvv, initialOperator)) === party;
  },
});
registerHealth(
  app,
  { db: () => databaseReady(config.database), canton: () => ledgerReady(currentOperations.ledger) },
  deny,
);
registerIamRoutes(app, db);
registerOnboardingRoutes(app, onboardingStore, onboarding);
registerPoolRoutes(app, poolStore, (request) => operations(request).pools);
registerPoolAuthorityRoutes(app, poolAuthority);
registerTokenRoutes(app, (request) => operations(request).tokens, config.developmentTokens);
registerSwapRoutes(app, (request) => operations(request).swaps);
registerLiquidityRoutes(app, (request) => operations(request).liquidity);
registerActivityRoutes(app, (request) => ({
  swaps: operations(request).swaps,
  liquidity: operations(request).liquidity,
  history: requestStore,
}));
registerSettlementRoutes(app, (request) => operations(request).settlements);
registerGovernanceRoutes(app, governance);
registerPoolAccessRoutes(app, poolAccess);

await app.listen({ host: '0.0.0.0', port: HTTP_PORT });
/** Each pass keeps its initial operator context; recovery and cancellation also run while paused. */
const workers = [
  startWorker('operator', RECONCILE_DELAY_MS, refreshOperator, app.log),
  startWorker('onboarding', RECONCILE_DELAY_MS, () => onboarding.reconcile(), app.log),
  startWorker('pool-access', RECONCILE_DELAY_MS, () => poolAccess.reconcile(), app.log),
  startWorker('pools', RECONCILE_DELAY_MS, () => currentOperations.pools.reconcile(), app.log),
  startWorker('pool-authority', RECONCILE_DELAY_MS, () => poolAuthority.reconcile(), app.log),
  startWorker('swaps', RECONCILE_DELAY_MS, () => currentOperations.requests.reconcile('swap'), app.log),
  startWorker('liquidity', RECONCILE_DELAY_MS, () => currentOperations.requests.reconcile('liquidity'), app.log),
  startWorker('settlement-recovery', RECONCILE_DELAY_MS, () => currentOperations.settlements.reconcile(), app.log),
  startWorker('request-cancellation', RECONCILE_DELAY_MS, () => currentOperations.cancellations.reconcile(), app.log),
  startWorker('settlement-automatic', RECONCILE_DELAY_MS, () => currentOperations.settlements.automatic(), app.log),
];

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info(`${signal} received; stopping`);
  const deadline = setTimeout(() => {
    app.log.warn('Shutdown timeout reached; closing active connections');
    app.server.closeAllConnections();
  }, SHUTDOWN_TIMEOUT_MS);
  await Promise.all([app.close(), ...workers.map((worker) => worker.stop())]);
  clearTimeout(deadline);
  await db.destroy();
  app.log.info('Stopped');
}

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    shutdown(signal).catch((error: unknown) => {
      app.log.error({ err: error }, 'Shutdown failed');
      process.exitCode = 1;
    });
  });
}
