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
import { TestTokenFixture } from '../canton/test-tokens.js';
import { currentOperatorParty } from '../canton/operator-succession.js';
import { loadBootstrapConfig } from '../platform/config.js';
import { createDatabase } from '../platform/database.js';
import { completeTogether } from '../platform/parallel.js';
import { loadDars } from './dars.js';
import { SqlFixtureStore } from './fixture-store.js';
import { DevelopmentFixtures } from './fixtures.js';
import { KeycloakFixtures } from './keycloak.js';
import { initializeSchema, requireCurrentGeneration } from './schema.js';

/** The Keycloak subject of the development operator in the Dex realm. */
const OPERATOR_SUBJECT = '00000000-0000-0000-0000-000000000003';
const OPERATOR_USERNAME = 'operator';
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
  const [dvvSubject, successorSubject] = await completeTogether([
    keycloak.user('dvv', config.dvvPassword),
    keycloak.user('successor', config.successorPassword),
  ]);
  await admin.ensureBrowserOperator(
    config.identityProviderId,
    config.issuer,
    config.jwkSetUri.href,
    OPERATOR_SUBJECT,
    await keycloak.userToken(OPERATOR_USERNAME, config.operatorPassword),
  );
  await admin.ensureBrowserOperator(
    config.identityProviderId,
    config.issuer,
    config.jwkSetUri.href,
    successorSubject,
    await keycloak.userToken('successor', config.successorPassword),
  );
  const fixtures = new DevelopmentFixtures(db, admin, keycloak, http, config.ledgerTokenUrl);
  const { dvv, issuer, operator, successor } = await fixtures.actors(config.operator, config);
  await completeTogether([
    fixtures.account('operator', config.issuer, OPERATOR_SUBJECT, 'OPERATOR', operator.party),
    fixtures.account('successor', config.issuer, successorSubject, 'OPERATOR', successor.party),
    fixtures.account('dvv', config.issuer, dvvSubject, 'DVV', dvv.party),
  ]);
  await fixtures.venueConfiguration(await dvv.ledger.singleSynchronizer(), await admin.participantId());
  const currentParty = await currentOperatorParty(dvv.ledger, dvv.party, operator.party);
  const current = [operator, successor].find((actor) => actor.party === currentParty);
  if (!current) throw new Error('Current pool operator has no configured service identity');
  const tokens = await TestTokenFixture.create(new SqlFixtureStore(db), issuer.ledger, dvv.ledger, current.ledger);
  await tokens.initialize();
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
  console.log('Bootstrap complete: funded BTC/USDC and ETH/USDC test pools and self-registration ready.');
} finally {
  await db.destroy();
}
