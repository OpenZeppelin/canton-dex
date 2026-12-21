import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'kysely';
import type { Ledger } from '../backend/src/canton/ledger.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { listVenueContracts, operatorLedger } from '../backend/src/venue/pools.js';
import { databaseConfig, requireEnv } from '../backend/src/platform/config.js';
import { createDatabase, type Db } from '../backend/src/platform/database.js';
import { connectSeeder, createAdministratorLedger, provisionIdentities } from './identities.js';
import { provideLiquidity } from './liquidity.js';
import { createDemoPoolSpecs, demoQuoteInstrumentId, getSeededPoolCatalog, getOperatorFunds } from './pool-catalog.js';
import { BOOTSTRAP_TICKET_TEMPLATE, demoArchive, runScript } from './script-runner.js';
import { onboardDemoUser } from './users.js';

const prefix = requireEnv('PARTY_HINT');
const demoPools = createDemoPoolSpecs(prefix);
const seedJournalKey = `${prefix}:liquidity-pools:${demoQuoteInstrumentId}`;
const administrator = createAdministratorLedger(requireEnv);

/** Runs the demo Daml script and returns the operator and DVV party IDs. */
function venueParties() {
  return runScript<{ operator: string; dvv: string }>(administrator, 'Bootstrap:ensureParties', prefix);
}

/** Funds both pools together. Retries use the command ID and ledger offset recorded in Postgres. */
async function fundVenue(db: Db, seeder: Ledger, operator: string, dvv: string) {
  const dex = await loadPackages();
  const listSeedContracts = () => listVenueContracts(dvv, [dex.pool, dex.delegation, dex.factory]);

  const actors = [dvv, operator];
  const offset = await operatorLedger.loadLedgerEnd();
  const {
    rows: [state],
  } = await sql<{
    package_id: string;
    command_id: string;
    user_id: string;
    begin_offset: string;
    complete: boolean;
  }>`SELECT package_id, command_id, user_id, begin_offset, complete FROM demo.seed_journal WHERE seed_key = ${seedJournalKey}`.execute(
    db,
  );
  const dar = (await administrator.loadSdk()).ledger.dar;
  const hasDex = await dar.check(dex.dexId);
  if (state?.complete && !hasDex)
    throw new Error('The completed seed refers to a DEX package that is missing from the participant');
  const contracts = hasDex ? await listSeedContracts() : [];
  const catalog = { pools: demoPools, templateId: dex.pool.id, dvv, seedComplete: state?.complete === true };
  let snapshot = getSeededPoolCatalog(contracts, catalog);
  const alreadySeeded = snapshot.outcome === 'funded';
  if (snapshot.outcome === 'retired') {
    console.log('The previously seeded pools are no longer active.');
    return snapshot.poolIds;
  }
  const manifest = new URL('./.daml/dist/manifest.json', import.meta.url);
  const packageId =
    state?.package_id ?? (JSON.parse(await readFile(manifest, 'utf8')) as { main_package_id: string }).main_package_id;
  const commandId = createHash('sha256')
    .update(JSON.stringify([packageId, ...actors, demoPools]))
    .digest('hex');
  const beginOffset = state ? Number(state.begin_offset) : offset;
  if (!alreadySeeded) {
    if (contracts.length)
      throw new Error('Existing venue governance has no matching demo pools. Use a fresh LocalNet for this demo seed.');
    if (!Number.isSafeInteger(beginOffset) || beginOffset < 0) throw new Error('Invalid saved ledger offset');
    if (state) {
      if (state.user_id !== seeder.identity.userId || state.command_id !== commandId) {
        throw new Error('The unresolved seed intent belongs to different parties or a different Ledger user');
      }
      if (!hasDex) throw new Error('The unresolved seed refers to a DEX package that is missing from the participant');
    } else {
      await dar.upload(await readFile(demoArchive), packageId, undefined, true);
    }
    // The SDK treats a name/version collision as success. Only the exact package can run this intent.
    if (!(await dar.check(packageId))) throw new Error(`The seed package ${packageId} is missing from the participant`);
  }
  if (!state) {
    await sql`INSERT INTO demo.seed_journal (seed_key, package_id, command_id, user_id, begin_offset, complete)
      VALUES (${seedJournalKey}, ${packageId}, ${commandId}, ${seeder.identity.userId}, ${String(offset)}, ${alreadySeeded})`.execute(
      db,
    );
  }
  if (!alreadySeeded) {
    await grantSeederRights(db, seeder, actors);
    let submissionError: unknown;
    try {
      await seeder.submit(
        actors,
        [],
        [
          {
            CreateAndExerciseCommand: {
              templateId: `${packageId}:${BOOTSTRAP_TICKET_TEMPLATE}`,
              createArguments: { dvv, operator },
              choice: 'Initialize',
              choiceArgument: { pools: demoPools },
            },
          },
        ],
        { commandId, deduplicationOffset: beginOffset },
      );
    } catch (error) {
      submissionError = error;
    }
    // A lost reply or duplicate command can still correspond to a committed seed.
    snapshot = getSeededPoolCatalog(await listSeedContracts(), catalog);
    if (snapshot.outcome !== 'funded')
      throw submissionError instanceof Error
        ? submissionError
        : new Error('Canton did not return the funded pools', { cause: submissionError });
  }
  if (!state?.complete) {
    await sql`UPDATE demo.seed_journal SET complete = true WHERE seed_key = ${seedJournalKey} AND NOT complete`.execute(
      db,
    );
  }
  console.log(`${alreadySeeded ? 'Preserved existing' : 'Funded'} demo pools: ${snapshot.poolIds.join(', ')}`);
  return snapshot.poolIds;
}

async function grantSeederRights(db: Db, seeder: Ledger, parties: string[]) {
  // Journal the grant before asking Canton so a restart can revoke it after a lost reply.
  const journal = await sql`UPDATE demo.seed_journal SET pending_rights = pending_rights || ${parties}::text[]
    WHERE seed_key = ${seedJournalKey}`.execute(db);
  if (journal.numAffectedRows !== 1n) throw new Error('Could not record temporary seeder rights');
  await (
    await administrator.loadSdk()
  ).user.rights.grant({
    userId: seeder.identity.userId,
    userRights: { actAs: parties },
  });
}

/** Revokes the seeder's pending grants, then clears the journal entries. */
async function revokePendingRights(db: Db, seederId: string): Promise<void> {
  const { rows } = await sql<{ seed_key: string; user_id: string; pending_rights: string[] }>`
    SELECT seed_key, user_id, pending_rights FROM demo.seed_journal WHERE cardinality(pending_rights) > 0`.execute(db);
  for (const row of rows) {
    if (row.user_id !== seederId) throw new Error('Outstanding grants belong to a different seeder');
    await (
      await administrator.loadSdk()
    ).user.rights.revoke({ userId: seederId, userRights: { actAs: row.pending_rights } });
    await sql`UPDATE demo.seed_journal SET pending_rights = '{}' WHERE seed_key = ${row.seed_key}`.execute(db);
  }
}

/** Sets up the demo identities and pools, then revokes the seeder's temporary signing rights. */
async function bootstrap(db: Db) {
  await sql`CREATE SCHEMA IF NOT EXISTS demo`.execute(db);
  await sql`CREATE TABLE IF NOT EXISTS demo.seed_journal (
    seed_key text PRIMARY KEY, package_id text NOT NULL, command_id text NOT NULL, user_id text NOT NULL,
    begin_offset bigint NOT NULL, complete boolean NOT NULL DEFAULT false, pending_rights text[] NOT NULL DEFAULT '{}'
  )`.execute(db);
  const services = await connectSeeder(administrator);
  const seederId = services.seeder.identity.userId;
  await revokePendingRights(db, seederId);
  const { operator, dvv } = await venueParties();
  await provisionIdentities(administrator, db, operator, dvv, services);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => revokePendingRights(db, seederId));
  const poolIds = await fundVenue(db, services.seeder, operator, dvv);
  if (!poolIds.length) return;
  const demoUsers = {
    db,
    administrator,
    ...services,
    operator,
    grantSeederRights: (parties: string[]) => grantSeederRights(db, services.seeder, parties),
  };
  const trader = await onboardDemoUser(demoUsers, 'bob', poolIds);
  const withSeederRights = async (parties: string[], run: () => Promise<void>) => {
    await demoUsers.grantSeederRights(parties);
    try {
      await run();
    } finally {
      await revokePendingRights(db, seederId);
    }
  };
  // TEMPORARY(deposit flow): the seeded position goes with the script that creates it.
  await provideLiquidity(services.seeder, withSeederRights, { operator, dvv, trader, poolCids: poolIds });
  await withSeederRights([dvv, operator], async () => {
    const input = { operator, dvv, funds: getOperatorFunds() };
    const minted = await runScript<string[]>(services.seeder, 'OperatorFunds:fundOperator', input);
    console.log(minted.length ? `Funded the operator with ${minted.join(', ')}` : 'Preserved the operator funds');
  });
}

await using db = createDatabase(databaseConfig, (error) => {
  console.error('Demo database connection failed', error);
});
await db.connection().execute(async (connection) => {
  // This one-shot process holds the session lock until closing the database, across committed seed journal writes.
  await sql`SELECT pg_advisory_lock(hashtext('canton-dex-bootstrap'))`.execute(connection);
  await bootstrap(connection);
});
