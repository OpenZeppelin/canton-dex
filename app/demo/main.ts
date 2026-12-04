import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sql } from 'kysely';
import { Ledger, createServiceTokens, type Contract } from '../backend/src/canton/ledger.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { databaseConfig, ledgerApiUrl, operatorCredentials, requireEnv } from '../backend/src/platform/config.js';
import { createDatabase, type Db } from '../backend/src/platform/database.js';
import { appProviderDiscoveryUrl, connectSeeder, provisionIdentities } from './identities.js';
import { requireObject } from '../backend/src/canton/helpers.js';

const archive = fileURLToPath(new URL('./.daml/dist/canton-dex-demo-0.1.0.dar', import.meta.url));
const prefix = requireEnv('PARTY_HINT');
const poolId = `${prefix}:base-quote`;
const administrator = new Ledger(ledgerApiUrl, {
  configUrl: appProviderDiscoveryUrl,
  clientId: requireEnv('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_ID'),
  clientSecret: requireEnv('AUTH_APP_PROVIDER_VALIDATOR_CLIENT_SECRET'),
  userId: requireEnv('AUTH_APP_PROVIDER_VALIDATOR_USER_ID'),
});

/** Runs the demo Daml script and returns the operator and DVV party IDs. */
async function venueParties() {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'dex-demo-'));
  const token = join(dir.path, 'token');
  const input = join(dir.path, 'prefix.json');
  const output = join(dir.path, 'parties.json');
  await writeFile(token, await createServiceTokens(administrator.identity).getAccessToken(), { mode: 0o600 });
  await writeFile(input, JSON.stringify(prefix));
  await promisify(execFile)('java', [
    '-jar',
    '/opt/daml/script-runner.jar',
    '--dar',
    archive,
    '--script-name',
    'Bootstrap:ensureParties',
    '--ledger-host',
    new URL(ledgerApiUrl).hostname,
    '--ledger-port',
    requireEnv('PARTICIPANT_LEDGER_PORT'),
    '--access-token-file',
    token,
    '--user-id',
    administrator.identity.userId,
    '--input-file',
    input,
    '--output-file',
    output,
  ]);
  return JSON.parse(await readFile(output, 'utf8')) as { operator: string; dvv: string };
}

/** Funds the demo pool once. Retries use the command ID and ledger offset recorded in Postgres. */
async function fundVenue(db: Db, seeder: Ledger, operator: string, dvv: string) {
  const dex = await loadPackages();
  const reader = new Ledger(ledgerApiUrl, operatorCredentials);
  const factory = { id: `${dex.dexId}:PoolFactory:PoolFactory`, query: '#canton-dex-ri:PoolFactory:PoolFactory' };
  const venueContracts = async () =>
    (await reader.listContracts(dvv, [dex.pool, dex.delegation, factory])).filter(
      (contract) => contract.value.dvv === dvv,
    );
  function currentPool(contracts: readonly Contract[]) {
    const matches = contracts.filter(
      (c) =>
        c.templateId === dex.pool.id && requireObject(requireObject(c.value.lpToken).instrument).id === `lp:${poolId}`,
    );
    if (matches.length > 1) throw new Error('Multiple pools match the demo venue');
    return matches[0];
  }

  const actors = [dvv, operator];
  const offset = await reader.loadLedgerEnd();
  const {
    rows: [state],
  } = await sql<{
    package_id: string;
    command_id: string;
    user_id: string;
    begin_offset: string;
    complete: boolean;
  }>`SELECT package_id, command_id, user_id, begin_offset, complete FROM demo.venue WHERE pool_id = ${poolId}`.execute(
    db,
  );
  const dar = (await administrator.loadSdk()).ledger.dar;
  const hasDex = await dar.check(dex.dexId);
  if (state?.complete && !hasDex)
    throw new Error('The completed seed refers to a DEX package that is missing from the participant');
  const contracts = hasDex ? await venueContracts() : [];
  let pool = currentPool(contracts);
  const existed = Boolean(pool);
  if (state?.complete) {
    console.log(
      pool ? `Preserved existing pool ${pool.contractId}` : 'The previously seeded pool is no longer active.',
    );
    return;
  }
  const manifest = new URL('./.daml/dist/manifest.json', import.meta.url);
  const packageId =
    state?.package_id ?? (JSON.parse(await readFile(manifest, 'utf8')) as { main_package_id: string }).main_package_id;
  const commandId = createHash('sha256')
    .update(JSON.stringify([packageId, ...actors, poolId]))
    .digest('hex');
  const beginOffset = state ? Number(state.begin_offset) : offset;
  if (!pool) {
    if (contracts.length)
      throw new Error('Existing venue governance has no matching demo pool; inspect the venue before retrying');
    if (!Number.isSafeInteger(beginOffset) || beginOffset < 0) throw new Error('Invalid saved ledger offset');
    if (state) {
      if (state.user_id !== seeder.identity.userId || state.command_id !== commandId) {
        throw new Error('The unresolved seed intent belongs to different parties or a different Ledger user');
      }
      if (!hasDex) throw new Error('The unresolved seed refers to a DEX package that is missing from the participant');
    } else {
      await dar.upload(await readFile(archive), packageId, undefined, true);
    }
    // The SDK treats a name/version collision as success. Only the exact package can run this intent.
    if (!(await dar.check(packageId))) throw new Error(`The seed package ${packageId} is missing from the participant`);
  }
  if (!state) {
    await sql`INSERT INTO demo.venue (pool_id, package_id, command_id, user_id, begin_offset, complete)
      VALUES (${poolId}, ${packageId}, ${commandId}, ${seeder.identity.userId}, ${String(offset)}, ${existed})`.execute(
      db,
    );
  }
  if (!pool) {
    // Journal the exact grant before asking Canton, including a request whose reply is lost.
    await sql`UPDATE demo.venue SET pending_rights = ${actors}::text[] WHERE pool_id = ${poolId}`.execute(db);
    await (
      await administrator.loadSdk()
    ).user.rights.grant({ userId: seeder.identity.userId, userRights: { actAs: actors } });
    let submissionError: unknown;
    try {
      await seeder.submit(
        actors,
        [],
        [
          {
            CreateAndExerciseCommand: {
              templateId: `${packageId}:Bootstrap:BootstrapTicket`,
              createArguments: { dvv, operator, poolId },
              choice: 'Initialize',
              choiceArgument: {},
            },
          },
        ],
        { commandId, deduplicationOffset: beginOffset },
      );
    } catch (error) {
      submissionError = error;
    }
    // A lost reply or duplicate command can still correspond to a committed pool.
    pool = currentPool(await venueContracts());
    if (!pool)
      throw submissionError instanceof Error
        ? submissionError
        : new Error('Canton did not return the funded pool', { cause: submissionError });
  }
  await sql`UPDATE demo.venue SET complete = true WHERE pool_id = ${poolId} AND NOT complete`.execute(db);
  console.log(existed ? `Preserved existing pool ${pool.contractId}` : `Funded demo pool ${pool.contractId}`);
}

/** Revokes the seeder's pending grants, then clears the saved list for each pool. */
async function revokePendingRights(db: Db, seederId: string): Promise<void> {
  const { rows } = await sql<{ pool_id: string; user_id: string; pending_rights: string[] }>`
    SELECT pool_id, user_id, pending_rights FROM demo.venue WHERE cardinality(pending_rights) > 0`.execute(db);
  for (const row of rows) {
    if (row.user_id !== seederId) throw new Error('Outstanding grants belong to a different seeder');
    await (
      await administrator.loadSdk()
    ).user.rights.revoke({ userId: seederId, userRights: { actAs: row.pending_rights } });
    await sql`UPDATE demo.venue SET pending_rights = '{}' WHERE pool_id = ${row.pool_id}`.execute(db);
  }
}

/** Sets up the demo identities and pool, then revokes the seeder's temporary signing rights. */
async function bootstrap(db: Db) {
  await sql`CREATE SCHEMA IF NOT EXISTS demo`.execute(db);
  await sql`CREATE TABLE IF NOT EXISTS demo.venue (
    pool_id text PRIMARY KEY, package_id text NOT NULL, command_id text NOT NULL, user_id text NOT NULL,
    begin_offset bigint NOT NULL, complete boolean NOT NULL DEFAULT false, pending_rights text[] NOT NULL DEFAULT '{}'
  )`.execute(db);
  const services = await connectSeeder(administrator);
  const seederId = services.seeder.identity.userId;
  await revokePendingRights(db, seederId);
  const { operator, dvv } = await venueParties();
  await provisionIdentities(administrator, db, operator, dvv, services);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => revokePendingRights(db, seederId));
  await fundVenue(db, services.seeder, operator, dvv);
}

await using db = createDatabase(databaseConfig, (error) => {
  console.error('Demo database connection failed', error);
});
await db.connection().execute(async (connection) => {
  // This one-shot process holds the session lock until closing the database, across committed seed journal writes.
  await sql`SELECT pg_advisory_lock(hashtext('canton-dex-bootstrap'))`.execute(connection);
  await bootstrap(connection);
});
