import { sql, type Kysely } from 'kysely';
import { DEX_PACKAGE_ID } from '../canton/packages.js';
import { RESET_INSTRUCTION, schemaStatements, type Database } from '../platform/database.js';

/** A scratch schema, created and dropped inside the initialization transaction. */
const REFERENCE_SCHEMA = 'dex_schema_reference';
const LEGACY_FAUCET_SCHEMA = 'dex_faucet_legacy_reference';
const LEGACY_FAUCET_TABLE = `
CREATE TABLE accounts (id UUID PRIMARY KEY);
CREATE TABLE dev_faucet_claims (
  account_id UUID PRIMARY KEY REFERENCES accounts(id),
  party_id TEXT UNIQUE NOT NULL,
  grant_id UUID UNIQUE NOT NULL,
  grant_command_id UUID UNIQUE NOT NULL,
  grant_cid TEXT,
  grant_begin_offset BIGINT,
  grant_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(grant_status IN ('PENDING','SUBMITTING','UNRESOLVED','CONFIRMED')),
  preparation_id UUID UNIQUE,
  prepared_transaction TEXT,
  prepared_hash TEXT,
  hashing_scheme_version INTEGER,
  expires_at TIMESTAMPTZ,
  claim_begin_offset BIGINT,
  status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK(status IN ('AVAILABLE','PREPARED','SUBMITTING','UNRESOLVED','COMPLETED')),
  update_id TEXT,
  error_code TEXT,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);`;

/** Columns, constraints and indexes of one schema, without schema-qualified names. */
async function catalog(trx: Kysely<Database>, schema: string): Promise<string[]> {
  await sql`SELECT set_config('search_path', ${schema}, true)`.execute(trx);
  const { rows } = await sql<{ entry: string }>`
    SELECT format('%s.%s %s %s %s', table_name, column_name, data_type, is_nullable, coalesce(column_default, '')) AS entry
      FROM information_schema.columns WHERE table_schema = ${schema}
    UNION ALL
    SELECT format('%s %s', t.relname, pg_get_constraintdef(c.oid))
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = ${schema}
    UNION ALL
    SELECT format('%s %s', tablename, regexp_replace(indexdef, 'INDEX \\S+ ON \\S+\\.', 'INDEX ON '))
      FROM pg_indexes WHERE schemaname = ${schema}
    ORDER BY 1`.execute(trx);
  return rows.map((row) => row.entry);
}

/** Upgrades only the recognized one-claim faucet table, retaining every grant and preparation. */
async function upgradeLegacyFaucet(trx: Kysely<Database>, application: string): Promise<void> {
  const actual = (await catalog(trx, application)).filter((entry) => entry.startsWith('dev_faucet_claims'));
  if (actual.length === 0 || actual.some((entry) => entry.startsWith('dev_faucet_claims.amounts '))) return;
  await sql.raw(`CREATE SCHEMA ${LEGACY_FAUCET_SCHEMA}`).execute(trx);
  await sql`SELECT set_config('search_path', ${LEGACY_FAUCET_SCHEMA}, true)`.execute(trx);
  await sql.raw(LEGACY_FAUCET_TABLE).execute(trx);
  const expected = (await catalog(trx, LEGACY_FAUCET_SCHEMA)).filter((entry) => entry.startsWith('dev_faucet_claims'));
  await sql.raw(`DROP SCHEMA ${LEGACY_FAUCET_SCHEMA} CASCADE`).execute(trx);
  await sql`SELECT set_config('search_path', ${application}, true)`.execute(trx);
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
    throw new Error('The faucet table differs from the supported legacy schema; no stored claims were changed');
  }
  const { rows: bundles } = await sql<{ amounts: string | null }>`
    SELECT jsonb_agg(jsonb_build_object(
      'instrument',jsonb_build_object('admin',c.issuer_party_id,'id',t.instrument_id),
      'symbol',t.symbol,'decimals',t.decimals,'amount',t.initial_claim_amount::text
    ) ORDER BY t.instrument_id) AS amounts
    FROM test_token_configuration c CROSS JOIN test_token_instruments t WHERE c.id=1`.execute(trx);
  const amounts = bundles[0]?.amounts;
  const { rows: counts } = await sql<{ count: bigint }>`SELECT count(*) AS count FROM dev_faucet_claims`.execute(trx);
  if ((counts[0]?.count ?? 0n) > 0n && amounts == null) {
    throw new Error('The legacy faucet token bundle is missing; no stored claims were changed');
  }
  await sql`ALTER TABLE dev_faucet_claims ADD COLUMN amounts JSONB, ADD COLUMN signature TEXT`.execute(trx);
  await sql`UPDATE dev_faucet_claims SET amounts=${amounts ?? '[]'}::jsonb`.execute(trx);
  await sql`ALTER TABLE dev_faucet_claims ALTER COLUMN amounts SET NOT NULL`.execute(trx);
  const { rows: constraints } = await sql<{ name: string }>`
    SELECT c.conname AS name FROM pg_constraint c
    JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=${application} AND t.relname='dev_faucet_claims'
      AND pg_get_constraintdef(c.oid) IN ('PRIMARY KEY (account_id)','UNIQUE (party_id)','UNIQUE (grant_id)')`.execute(
    trx,
  );
  for (const constraint of constraints) {
    await sql`ALTER TABLE dev_faucet_claims DROP CONSTRAINT ${sql.id(constraint.name)}`.execute(trx);
  }
  await sql`ALTER TABLE dev_faucet_claims ADD PRIMARY KEY (grant_id)`.execute(trx);
}

/**
 * Applies `db/schema.sql` in one transaction. Existing data is kept; a schema that differs from
 * the file in any column, constraint or index is rejected. The recognized legacy faucet table
 * is upgraded before that comparison so completed claim history remains available.
 */
export async function initializeSchema(db: Kysely<Database>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const application = (await sql<{ schema: string }>`SELECT current_schema() AS schema`.execute(trx)).rows[0]?.schema;
    if (!application) throw new Error('The database session has no current schema');
    await upgradeLegacyFaucet(trx, application);
    await sql.raw(schemaStatements()).execute(trx);
    await sql.raw(`CREATE SCHEMA ${REFERENCE_SCHEMA}`).execute(trx);
    await sql`SELECT set_config('search_path', ${REFERENCE_SCHEMA}, true)`.execute(trx);
    await sql.raw(schemaStatements()).execute(trx);
    const expected = await catalog(trx, REFERENCE_SCHEMA);
    const actual = await catalog(trx, application);
    await sql.raw(`DROP SCHEMA ${REFERENCE_SCHEMA} CASCADE`).execute(trx);
    await sql`SELECT set_config('search_path', ${application}, true)`.execute(trx);
    const unexpected = actual.filter((entry) => !expected.includes(entry));
    const missing = expected.filter((entry) => !actual.includes(entry));
    if (unexpected.length > 0 || missing.length > 0) {
      throw new Error(
        `The application database has an incompatible schema (${[...missing, ...unexpected].slice(0, 3).join('; ')}). ${RESET_INSTRUCTION}.`,
      );
    }
  });
}

/** Stops bootstrap if any stored pool uses a different DEX package. */
export async function requireCurrentGeneration(db: Kysely<Database>): Promise<void> {
  const { count } = await db
    .selectFrom('pools')
    .select((row) => row.fn.countAll<bigint>().as('count'))
    .where('package_id', '<>', DEX_PACKAGE_ID)
    .executeTakeFirstOrThrow();
  if (count !== 0n) {
    throw new Error(
      `This contract generation needs fresh local participant and application databases. ${RESET_INSTRUCTION}.`,
    );
  }
}
