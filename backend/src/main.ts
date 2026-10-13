/**
 * Starts the authenticated API and background reconciliation workers.
 *
 * @remarks
 * Each operator context has a fixed ledger identity. Requests capture their operator context;
 * former operators' contexts remain available for command recovery after ownership changes.
 * Settlement workers call workflows directly.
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
import { CantonOperatorSuccession } from './canton/operator-succession.js';
import { CantonPoolOperators } from './canton/pool-operators.js';
import { CantonPoolAuthority, CantonPoolLedger } from './canton/pool-ledger.js';
import { CantonPoolAccess } from './canton/pool-access.js';
import { CantonPools, poolTerms, type PoolObservations } from './canton/pools.js';
import { CantonSettlementLedger } from './canton/settlement-ledger.js';
import { TestTokenFixture } from './canton/test-tokens.js';
import { DEX_PACKAGE_ID, packageOf } from './canton/packages.js';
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
import { deny, registerAuthentication, requireCaller } from './iam/authentication.js';
import { registerIamRoutes } from './iam/routes.js';
import { registerLiquidityRoutes } from './liquidity/routes.js';
import { LiquidityWorkflow } from './liquidity/workflow.js';
import { ConfiguredPriceSource } from './market/prices.js';
import { registerMarketRoutes } from './market/routes.js';
import { MarketStore } from './market/store.js';
import { MarketWorkflow } from './market/workflow.js';
import { registerOnboardingRoutes } from './onboarding/routes.js';
import { OnboardingStore } from './onboarding/store.js';
import { OnboardingWorkflow } from './onboarding/workflow.js';
import { OperatorCommandStore } from './operations/commands.js';
import { WalletRequestStore } from './operations/requests.js';
import { WalletWorkflow } from './operations/wallet-workflow.js';
import type { WorkflowOperatorScope } from './operations/scope.js';
import { loadConfig } from './platform/config.js';
import { createDatabase, databaseReady, requireSchema } from './platform/database.js';
import { registerHealth } from './platform/health.js';
import { createServer } from './platform/server.js';
import { startWorker } from './platform/worker.js';
import { AccessDenied, NotFound, Unavailable } from './platform/errors.js';
import { pathUuid, readJsonObject } from './platform/request.js';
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
/** Pool snapshots refresh even when no browser requests market data. */
const MARKET_REFRESH_DELAY_MS = 30_000;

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

/**
 * Creates one operator's fixed ledger and workflow context. Requests retain their selected
 * context through completion, including after pool ownership changes.
 */
function createOperations(ledger: Ledger, operatorParty: string) {
  const pools = new PoolWorkflow(poolStore, new CantonPoolLedger(ledger, registry, tokenRegistry), registry, app.log);
  const commands = new OperatorCommands(ledger, commandStore, app.log);
  const scope: WorkflowOperatorScope = {
    poolIds: () => ownedPoolIds(operatorParty),
    ownsCommand: async (commandId, kind, poolId) => {
      const actor = await commands.actor(commandId, kind);
      if (actor !== undefined && operationsByParty.has(actor)) return actor === operatorParty;
      return (await scope.poolIds()).includes(poolId);
    },
  };
  const tokens = new TokenWorkflow(
    tokenStore,
    new CantonTokenLedger(ledger, interactive, tokenStore, registry, commands, app.log, issuerLedger),
    app.log,
  );
  const cantonPools = new CantonPools(ledger, poolStore, tokenRegistry);
  const requestLedger = new CantonRequestLedger(ledger, cantonPools, poolStore, tokenStore, interactive, tokenRegistry);
  const requests = new WalletWorkflow(requestStore, requestLedger, poolStore, app.log, undefined, scope);
  const swaps = new SwapWorkflow(requests);
  const liquidity = new LiquidityWorkflow(requests);
  const settlements = new SettlementWorkflow(
    settlementStore,
    new CantonSettlementLedger(ledger, cantonPools, commands, tokenRegistry, requestLedger),
    app.log,
    undefined,
    scope,
  );
  const cancellations = new CancellationWorkflow(
    settlementStore,
    new CantonCancellationLedger(ledger, poolStore, commands),
    app.log,
    undefined,
    scope,
  );
  return { ledger, operatorParty, pools, cantonPools, tokens, requests, swaps, liquidity, settlements, cancellations };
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
const dvv = await poolStore.dvv();
if ((await dvvLedger.primaryParty()) !== dvv) throw new Error('DVV identity differs from the venue authority');
const authority = new CantonOperatorSuccession(dvvLedger, dvv);
const poolOwnership = new CantonPoolOperators(dvvLedger, dvv);
/** Reads pool ownership from venue configurations for request routing. */
function poolOperators(): Promise<ReadonlyMap<string, string>> {
  return poolOwnership.read();
}
async function ownedPoolIds(party: string): Promise<string[]> {
  return [...(await poolOperators())].filter(([, operator]) => operator === party).map(([poolId]) => poolId);
}
const operationsByParty = new Map<string, Operations>();
const readyOperators = new Set<string>();
const defaultOperations = createOperations(operator, initialOperator);
operationsByParty.set(initialOperator, defaultOperations);
// A restarted process also recovers immutable commands of operators who no longer own a pool.
for (const [party, ledger] of operatorLedgers) {
  if (!operationsByParty.has(party)) operationsByParty.set(party, createOperations(ledger, party));
}
const poolAuthority = new PoolAuthorityWorkflow(
  poolStore,
  new CantonPoolAuthority(dvvLedger, registry, tokenRegistry),
  app.log,
);

const operatorChange = new Mutex();
function refreshOperators(refreshCatalogFor?: string): Promise<void> {
  return operatorChange.runExclusive(async () => {
    const owners = new Set([initialOperator, ...(await poolOperators()).values()]);
    for (const party of owners) {
      const ready = readyOperators.has(party);
      if (ready && party !== refreshCatalogFor) continue;
      try {
        if (!ready) {
          const ledger = operatorLedgers.get(party);
          if (!ledger) throw new Error('Current pool operator has no configured service identity');
          const fixture = await TestTokenFixture.create(new SqlFixtureStore(db), issuerLedger, dvvLedger, ledger);
          if (party === initialOperator) await fixture.prepareOperator();
          else await fixture.preparePoolOperator();
        }
        const next = operationsByParty.get(party);
        if (!next) throw new Error('Current pool operator has no configured workflow context');
        // Each accepted pool needs a durable catalogue refresh, including an already active successor.
        await next.pools.adminPools();
        readyOperators.add(party);
        if (!ready) app.log.info({ operator: party }, 'Pool operator ready');
      } catch (error) {
        if (party === refreshCatalogFor) {
          readyOperators.delete(party);
          throw error;
        }
        app.log.warn({ err: error, operator: party }, 'Pool operator activation will retry');
      }
    }
  });
}
await refreshOperators();

/** Shares informational ACS reads across one market refresh, retaining current operator routing. */
async function beginMarketPoolRead() {
  const offset = await dvvLedger.ledgerEnd();
  const observations = new Map<string, PoolObservations>();
  return async (poolId: string) => {
    const owner = (await poolOperators()).get(poolId);
    if (owner === undefined) throw new NotFound();
    const context = operationsByParty.get(owner);
    if (!context || !readyOperators.has(owner)) throw new Unavailable('The pool operator is not ready');
    let pools = observations.get(owner);
    if (!pools) {
      pools = context.cantonPools.observeAt(offset);
      observations.set(owner, pools);
    }
    const snapshot = await pools.components(poolId);
    if (snapshot.config.venueOperator !== owner) throw new Unavailable('The pool operator changed during the read');
    return {
      poolId: snapshot.poolId,
      name: snapshot.name,
      paused: snapshot.paused,
      pausedAt: snapshot.pausedAt,
      settings: poolTerms(snapshot.pool, snapshot.config, snapshot.state),
      configId: snapshot.configEvent.contractId,
      stateId: snapshot.stateEvent.contractId,
      packageId: packageOf(snapshot.poolEvent.templateId),
      createdAt: snapshot.poolEvent.createdAt,
      updatedAt: snapshot.observedAt,
    };
  };
}

const market = new MarketWorkflow(
  new MarketStore(db, (poolId) => poolStore.pool(poolId, DEX_PACKAGE_ID)),
  new ConfiguredPriceSource(config.marketPrices),
  async (poolId) => (await beginMarketPoolRead())(poolId),
  undefined,
  beginMarketPoolRead,
);

const governance = new GovernanceWorkflow(
  new GovernanceStore(db),
  dvv,
  authority,
  new Map([...operatorLedgers].map(([party, ledger]) => [party, new CantonOperatorSuccession(ledger, dvv)])),
  () => initialOperator,
  refreshOperators,
  (party) => readyOperators.has(party),
);

const poolAccess = new PoolAccessWorkflow(
  new PoolAccessStore(db, DEX_PACKAGE_ID),
  new CantonPoolAccess(dvvLedger, dvv, operatorLedgers, new OperatorCommandStore(db), app.log),
  (party) => readyOperators.has(party),
  app.log,
);

const requests = new WeakMap<FastifyRequest, Operations>();
app.addHook('onRequest', (request, _reply, done) => {
  requests.set(request, defaultOperations);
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
    const party = await accountParty(db, account.id);
    const context = party === null ? undefined : operationsByParty.get(party);
    if (!context || !readyOperators.has(context.operatorParty)) return false;
    const owners = await poolOperators();
    if (![...owners.values()].includes(context.operatorParty) && !(owners.size === 0 && party === initialOperator))
      return false;
    requests.set(request, context);
    return true;
  },
});

/** Bind trader commands to the selected pool; their stored quote/preparation retains its pool. */
app.addHook('preHandler', async (request) => {
  const caller = request.caller?.account;
  if (caller?.role !== 'TRADER') return;
  const params = request.params as Record<string, unknown>;
  const route = request.routeOptions.url ?? '';
  const family = route.startsWith('/v1/swaps')
    ? 'swap'
    : route.startsWith('/v1/lp/deposit')
      ? 'deposit'
      : route.startsWith('/v1/lp/withdraw')
        ? 'withdraw'
        : undefined;
  let poolId = route === '/v1/pools/:poolId' && typeof params.poolId === 'string' ? params.poolId : undefined;
  if (family) {
    if (request.method !== 'POST') return;
    const id = family === 'swap' ? params.swapId : params.requestId;
    if (route.endsWith('/prepare') && typeof id === 'string') {
      poolId = (await requestStore.owned(family, pathUuid(id), caller)).terms.poolId;
    } else {
      let body: Record<string, unknown>;
      try {
        body = readJsonObject(request);
      } catch {
        return; // The handler retains the usual path/body validation order and error response.
      }
      if (route.endsWith('/quote') && typeof body.poolId === 'string') poolId = body.poolId;
      else if (route.endsWith('/submit') && typeof body.preparationId === 'string') {
        const pending = await requestStore.pendingOwned(family, pathUuid(body.preparationId), caller);
        if (pending.signature !== null) return;
        poolId = pending.request.terms.poolId;
      } else if (route.endsWith('/prepare') && typeof body.quoteId === 'string')
        poolId = (await requestStore.quote(family, pathUuid(body.quoteId), caller)).poolId;
    }
  }
  if (poolId === undefined) return;
  const operator = (await poolOperators()).get(poolId);
  if (!operator) return; // The domain handler returns the usual unknown-pool error.
  const context = operationsByParty.get(operator);
  if (!context || (family && !readyOperators.has(operator))) throw new Unavailable('The pool operator is not ready');
  requests.set(request, context);
});

async function authorizePool(request: FastifyRequest, poolId: string): Promise<void> {
  if ((await poolOperators()).get(poolId) !== operations(request).operatorParty) {
    throw new AccessDenied('Only the current pool operator may administer this pool');
  }
}
async function operatorPoolIds(request: FastifyRequest): Promise<readonly string[]> {
  const party = await accountParty(db, requireCaller(request).account.id);
  return party === null ? [] : ownedPoolIds(party);
}
registerHealth(app, { db: () => databaseReady(db), canton: () => ledgerReady(defaultOperations.ledger) }, deny);
registerIamRoutes(app, db);
registerOnboardingRoutes(app, onboardingStore, onboarding, authorizePool, operatorPoolIds);
registerPoolRoutes(app, (request) => operations(request).pools, authorizePool);
registerMarketRoutes(app, market);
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
/** Current owners handle their pools; original contexts remain available for durable command recovery. */
async function eachOperator(run: (context: Operations) => Promise<void>): Promise<void> {
  const results = await Promise.allSettled([...operationsByParty.values()].map(run));
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []));
  if (failures.length > 0) throw new AggregateError(failures, 'Operator workflows failed');
}
const workers = [
  startWorker('market', MARKET_REFRESH_DELAY_MS, () => market.refreshAll(), app.log),
  startWorker('operator', RECONCILE_DELAY_MS, refreshOperators, app.log),
  startWorker('onboarding', RECONCILE_DELAY_MS, () => onboarding.reconcile(), app.log),
  startWorker('pool-access', RECONCILE_DELAY_MS, () => poolAccess.reconcile(), app.log),
  startWorker('pools', RECONCILE_DELAY_MS, () => eachOperator((context) => context.pools.reconcile()), app.log),
  startWorker('pool-authority', RECONCILE_DELAY_MS, () => poolAuthority.reconcile(), app.log),
  startWorker(
    'swaps',
    RECONCILE_DELAY_MS,
    () => eachOperator((context) => context.requests.reconcile('swap')),
    app.log,
  ),
  startWorker(
    'liquidity',
    RECONCILE_DELAY_MS,
    () => eachOperator((context) => context.requests.reconcile('liquidity')),
    app.log,
  ),
  startWorker(
    'settlement-recovery',
    RECONCILE_DELAY_MS,
    () => eachOperator((context) => context.settlements.reconcile()),
    app.log,
  ),
  startWorker(
    'request-cancellation',
    RECONCILE_DELAY_MS,
    () => eachOperator((context) => context.cancellations.reconcile()),
    app.log,
  ),
  startWorker(
    'settlement-automatic',
    RECONCILE_DELAY_MS,
    () => eachOperator((context) => context.settlements.automatic()),
    app.log,
  ),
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
