import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sql } from 'kysely';
import { requireObject } from '../backend/src/canton/helpers.js';
import { Ledger, createServiceTokens, type Contract } from '../backend/src/canton/ledger.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { databaseConfig, ledgerApiUrl, operatorCredentials, requireEnv } from '../backend/src/platform/config.js';
import { createDatabase, type Db } from '../backend/src/platform/database.js';
import { appProviderDiscoveryUrl, connectSeeder, provisionIdentities } from './identities.js';
import { onboardDemoUser } from './users.js';

const archive = fileURLToPath(new URL('./.daml/dist/canton-dex-demo-0.1.0.dar', import.meta.url));
const prefix = requireEnv('PARTY_HINT');
const demoQuoteInstrumentId = 'cUSDC';
function createSeedPool(baseInstrumentId: string) {
  return {
    poolId: `${prefix}:${baseInstrumentId}-${demoQuoteInstrumentId}`,
    baseInstrumentId,
    quoteInstrumentId: demoQuoteInstrumentId,
  };
}
const seedPools = [createSeedPool('dCBTC'), createSeedPool('deXAU')] as const;
const seedJournalKey = `${prefix}:liquidity-pools:${demoQuoteInstrumentId}`;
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

/** Funds both pools together. Retries use the command ID and ledger offset recorded in Postgres. */
async function fundVenue(db: Db, seeder: Ledger, operator: string, dvv: string) {
  const dex = await loadPackages();
  const reader = new Ledger(ledgerApiUrl, operatorCredentials);
  const factory = { id: `${dex.dexId}:PoolFactory:PoolFactory`, query: '#canton-dex-ri:PoolFactory:PoolFactory' };
  const venueContracts = async () =>
    (await reader.listContracts(dvv, [dex.pool, dex.delegation, factory])).filter(
      (contract) => contract.value.dvv === dvv,
    );
  function findSeededPools(contracts: readonly Contract[]) {
    const poolContracts = contracts.filter((contract) => contract.templateId === dex.pool.id);
    const matchedPools = seedPools.flatMap(({ poolId, baseInstrumentId, quoteInstrumentId }) => {
      const matches = poolContracts.filter(
        (pool) => requireObject(requireObject(pool.value.lpToken).instrument).id === `lp:${poolId}`,
      );
      if (matches.length > 1) throw new Error(`Multiple demo pools match ${poolId}`);
      const [pool] = matches;
      if (!pool) return [];
      const baseInstrument = requireObject(requireObject(pool.value.baseToken).instrument);
      const quoteInstrument = requireObject(requireObject(pool.value.quoteToken).instrument);
      if (
        baseInstrument.id !== baseInstrumentId ||
        quoteInstrument.id !== quoteInstrumentId ||
        baseInstrument.admin !== dvv ||
        quoteInstrument.admin !== dvv
      )
        throw new Error(`Demo pool ${poolId} has unexpected instruments`);
      return [pool];
    });
    return matchedPools;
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
  }>`SELECT package_id, command_id, user_id, begin_offset, complete FROM demo.seed_journal WHERE seed_key = ${seedJournalKey}`.execute(
    db,
  );
  const dar = (await administrator.loadSdk()).ledger.dar;
  const hasDex = await dar.check(dex.dexId);
  if (state?.complete && !hasDex)
    throw new Error('The completed seed refers to a DEX package that is missing from the participant');
  const contracts = hasDex ? await venueContracts() : [];
  let pools = findSeededPools(contracts);
  const alreadySeeded = pools.length > 0;
  if (state?.complete) {
    console.log(
      alreadySeeded
        ? `Preserved existing demo pools: ${pools.map((pool) => pool.contractId).join(', ')}`
        : 'The previously seeded pools are no longer active.',
    );
    return pools.map((pool) => pool.contractId);
  }
  if (alreadySeeded && pools.length !== seedPools.length) {
    throw new Error('Only part of the demo pool catalogue is active. Inspect the venue before retrying.');
  }
  const manifest = new URL('./.daml/dist/manifest.json', import.meta.url);
  const packageId =
    state?.package_id ?? (JSON.parse(await readFile(manifest, 'utf8')) as { main_package_id: string }).main_package_id;
  const commandId = createHash('sha256')
    .update(JSON.stringify([packageId, ...actors, seedPools]))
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
      await dar.upload(await readFile(archive), packageId, undefined, true);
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
              templateId: `${packageId}:Bootstrap:BootstrapTicket`,
              createArguments: { dvv, operator },
              choice: 'Initialize',
              choiceArgument: { pools: seedPools },
            },
          },
        ],
        { commandId, deduplicationOffset: beginOffset },
      );
    } catch (error) {
      submissionError = error;
    }
    // A lost reply or duplicate command can still correspond to a committed seed.
    pools = findSeededPools(await venueContracts());
    if (pools.length !== seedPools.length)
      throw submissionError instanceof Error
        ? submissionError
        : new Error('Canton did not return the funded pools', { cause: submissionError });
  }
  await sql`UPDATE demo.seed_journal SET complete = true WHERE seed_key = ${seedJournalKey} AND NOT complete`.execute(
    db,
  );
  const poolContractIds = pools.map((pool) => pool.contractId).join(', ');
  console.log(
    alreadySeeded ? `Preserved existing demo pools: ${poolContractIds}` : `Funded demo pools: ${poolContractIds}`,
  );
  return pools.map((pool) => pool.contractId);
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
  const demoUsers = {
    db,
    administrator,
    ...services,
    operator,
    grantSeederRights: (parties: string[]) => grantSeederRights(db, services.seeder, parties),
  };
  await onboardDemoUser(demoUsers, 'bob', poolIds);
}

await using db = createDatabase(databaseConfig, (error) => {
  console.error('Demo database connection failed', error);
});
await db.connection().execute(async (connection) => {
  // This one-shot process holds the session lock until closing the database, across committed seed journal writes.
  await sql`SELECT pg_advisory_lock(hashtext('canton-dex-bootstrap'))`.execute(connection);
  await bootstrap(connection);
});
