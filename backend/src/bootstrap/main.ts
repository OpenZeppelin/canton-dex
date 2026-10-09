/**
 * Prepares schema, Daml packages, identities and development fixtures.
 *
 * @remarks
 * A separate setup process run before the API. It uploads and vets DARs and configures participant
 * identities; ordinary HTTP requests do not invoke it.
 *
 * @packageDocumentation
 */
import { sql } from 'kysely';
import { CantonAdmin } from '../canton/admin.js';
import { ServiceCredentials } from '../canton/credentials.js';
import { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import { configuredOperatorLedgers } from '../canton/operator-identities.js';
import { TestTokenFixture } from '../canton/test-tokens.js';
import { venueConfigurations } from '../canton/operator-succession.js';
import { bootstrapFixtureName, loadBootstrapConfig } from '../platform/config.js';
import { createDatabase } from '../platform/database.js';
import { completeTogether } from '../platform/parallel.js';
import { loadDars } from './dars.js';
import { DEMO_PARTIES } from '../demo/parties.js';
import { SqlFixtureStore } from './fixture-store.js';
import { DevelopmentFixtures } from './fixtures.js';
import { KeycloakFixtures } from './keycloak.js';
import { initializeSchema, requireCurrentGeneration } from './schema.js';

/** Serializes concurrent bootstrap runs against one application database. */
const BOOTSTRAP_LOCK = 4_202_609;

const config = loadBootstrapConfig(process.env);
const db = createDatabase(config.database, (error) => {
  console.warn('Idle PostgreSQL connection failed', error);
});

async function bootstrap(): Promise<void> {
  // Resolve and validate the complete generation before any remote package mutation.
  const dars = await loadDars(config.darDirectory);
  await initializeSchema(db);
  await requireCurrentGeneration(db);
  const http = new LedgerHttp(config.ledgerApiUrl);
  const administrator = Ledger.service(http, new ServiceCredentials(config.ledgerTokenUrl, config.administrator));
  const admin = new CantonAdmin(administrator);
  const uploads = await admin.ensureDars(dars);
  console.log(`DAR packages ready: ${String(uploads)} uploaded, ${String(dars.length - uploads)} reused.`);
  const keycloak = new KeycloakFixtures(config.keycloakUrl, config.keycloakUsername, config.keycloakPassword);
  await keycloak.enableRegistration();
  const operatorName = bootstrapFixtureName(DEMO_PARTIES.operator.name, config.fixtureNamespace);
  const dvvName = bootstrapFixtureName(DEMO_PARTIES.dvv.name, config.fixtureNamespace);
  const [operatorSubject, dvvSubject] = await completeTogether([
    keycloak.user(operatorName, config.operatorPassword),
    keycloak.user(dvvName, config.dvvPassword),
  ]);
  await admin.ensureBrowserOperator(
    config.identityProviderId,
    config.issuer,
    config.jwkSetUri.href,
    operatorSubject,
    await keycloak.userToken(operatorName, config.operatorPassword),
  );
  const fixtures = new DevelopmentFixtures(db, admin, keycloak, http, config.ledgerTokenUrl, config.fixtureNamespace);
  const { dvv, issuer, operator } = await fixtures.actors(config.operator, config);
  await completeTogether([
    fixtures.account(
      DEMO_PARTIES.operator.name,
      config.issuer,
      operatorSubject,
      DEMO_PARTIES.operator.role,
      operator.party,
    ),
    fixtures.account(DEMO_PARTIES.dvv.name, config.issuer, dvvSubject, DEMO_PARTIES.dvv.role, dvv.party),
  ]);
  await fixtures.venueConfiguration(await dvv.ledger.singleSynchronizer(), await admin.participantId());
  const operators = await configuredOperatorLedgers(
    http,
    config.ledgerTokenUrl,
    operator.ledger,
    config.operatorIdentities,
  );
  const configurations = await venueConfigurations(dvv.ledger, dvv.party, await dvv.ledger.ledgerEnd());
  const owners = new Set(configurations.map((configuration) => configuration.value.venueOperator));
  for (const owner of owners) {
    if (!operators.has(owner)) throw new Error('Current pool operator has no configured service identity');
  }
  const store = new SqlFixtureStore(db);
  const tokens = await TestTokenFixture.create(store, issuer.ledger, dvv.ledger, operator.ledger);
  await tokens.initialize(operators, config.bootstrapFixturePools);
  for (const owner of owners) {
    if (owner === operator.party) continue;
    const ledger = operators.get(owner);
    if (!ledger) throw new Error('Current pool operator has no configured service identity');
    const fixture = await TestTokenFixture.create(store, issuer.ledger, dvv.ledger, ledger);
    await fixture.preparePoolOperator();
  }
}

try {
  await db.connection().execute(async (lock) => {
    await sql`SELECT pg_advisory_lock(${BOOTSTRAP_LOCK})`.execute(lock);
    try {
      await bootstrap();
    } finally {
      await sql`SELECT pg_advisory_unlock(${BOOTSTRAP_LOCK})`.execute(lock);
    }
  });
  console.log(
    config.bootstrapFixturePools
      ? 'Bootstrap complete: funded BTC/USDC and ETH/USDC test pools and self-registration ready.'
      : 'Bootstrap complete: token registries, faucet, pool factory and self-registration ready.',
  );
} finally {
  await db.destroy();
}
