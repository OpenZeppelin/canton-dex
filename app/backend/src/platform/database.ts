import { readFileSync } from 'node:fs';
import { Kysely, PostgresDialect, sql, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';
import type { Role } from '../iam/accounts.js';
import type { Decision } from '../onboarding/model.js';

type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;

interface AccountsTable {
  id: string;
  issuer: string;
  subject: string;
  display_name: string;
  role: Role;
  party_id: Nullable<string>;
}

export interface OnboardingsTable {
  id: string;
  account_id: string;
  application: string;
  created_at: Generated<string>;
  kyc_result: 'PASS';
  party_mode: 'external';
  review_decision: Nullable<Decision>;
  reviewed_by: Nullable<string>;
  reviewed_at: Nullable<string>;
  approved_pools: ColumnType<string, string | undefined, string>;
  party_hint: Nullable<string>;
  preparation_id: Nullable<string>;
  topology: Nullable<string>;
  preparation_expires_at: Nullable<string>;
  party_signature: Nullable<string>;
  registration_attempts: Nullable<number>;
  registration_failure: Nullable<'REJECTED' | 'CONFLICT' | 'UNRESOLVED'>;
  party_confirmed: Generated<boolean>;
  issuance_command_id: Nullable<string>;
  issuance_begin_offset: Nullable<string>;
  issuance_unresolved: Generated<boolean>;
  ledger_steps: Nullable<string>;
}

interface Database {
  accounts: AccountsTable;
  onboardings: OnboardingsTable;
}

export type Db = Kysely<Database>;

/**
 * Creates a UTC connection pool that leaves timestamps and JSON as text for exact
 * decoding. onError handles idle-connection failures. The owner must call db.destroy().
 */
export function createDatabase(config: pg.PoolConfig, onError: (error: Error) => void): Db {
  const types = new pg.TypeOverrides();
  for (const oid of [pg.types.builtins.TIMESTAMPTZ, pg.types.builtins.JSON, pg.types.builtins.JSONB]) {
    types.setTypeParser(oid, (value) => value);
  }
  const pool = new pg.Pool({
    ...config,
    max: 8,
    connectionTimeoutMillis: 30_000,
    options: `${config.options ?? ''} -c TimeZone=UTC`,
    types,
  });
  pool.on('error', onError);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/**
 * Applies schema.sql in one transaction, serializing concurrent initialization.
 * Existing local installations pick up the same additive schema changes as fresh databases.
 */
export async function initializeDatabase(db: Db): Promise<void> {
  const schema = readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8');
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext('canton-dex-schema'))`.execute(trx);
    await sql.raw(schema).execute(trx);
  });
}
