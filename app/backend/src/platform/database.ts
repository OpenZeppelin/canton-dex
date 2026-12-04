import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';
import type { Decision, LedgerStep, OnboardingApplication, PartyStatus, PartyTopology, Role } from '@canton-dex/shared';

type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;
/** A JSONB column: read as its parsed value, written as JSON text. */
type Json<T> = ColumnType<T, string, string>;
type NullableJson<T> = ColumnType<T | null, string | null | undefined, string | null>;

interface AccountsTable {
  id: string;
  issuer: string;
  subject: string;
  display_name: string;
  role: Role;
  party_id: Nullable<string>;
  party_is_remote: Generated<boolean>;
}

export interface StoredPartyChallenge {
  partyId: string;
  operator: string;
  synchronizerId: string;
  beginOffset: number;
}

/** `schema.sql` constrains which of these columns are set together. */
export interface OnboardingsTable {
  id: string;
  account_id: string;
  application: Json<OnboardingApplication>;
  created_at: Generated<string>;
  review_decision: Nullable<Decision>;
  reviewed_by: Nullable<string>;
  reviewed_at: Nullable<string>;
  approved_pools: ColumnType<string[], string | undefined, string>;
  party_hint: Nullable<string>;
  preparation_id: Nullable<string>;
  topology: NullableJson<PartyTopology>;
  preparation_expires_at: Nullable<string>;
  party_signature: Nullable<string>;
  party_challenge: NullableJson<StoredPartyChallenge>;
  registration_attempts: Nullable<number>;
  party_status: Nullable<PartyStatus>;
  issuance_command_id: Nullable<string>;
  issuance_begin_offset: Nullable<string>;
  issuance_unresolved: Generated<boolean>;
  ledger_steps: NullableJson<LedgerStep[]>;
}

export interface DepositRequestsTable {
  id: string;
  trader_account_id: string;
  pool_id: string;
  base_amount: string;
  quote_amount: string;
  created_at: Generated<string>;
}

export interface Database {
  accounts: AccountsTable;
  onboardings: OnboardingsTable;
  deposit_requests: DepositRequestsTable;
}

export type Db = Kysely<Database>;

/** Formats PostgreSQL UTC timestamp text as an ISO instant, retaining microseconds. */
export function isoInstant(timestamptz: string): string {
  const [, date, time, fraction = ''] =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/.exec(timestamptz) ?? [];
  if (!date || !time) throw new Error(`Unexpected PostgreSQL timestamp ${timestamptz}`);
  const digits = fraction.replace(/0+$/, '');
  return `${date}T${time}${digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`}Z`;
}

/**
 * Creates a PostgreSQL pool that uses UTC. Timestamps stay as text so updates can match the exact microsecond.
 * Idle connection errors go to `onError`. Call `db.destroy()` to close the pool.
 */
export function createDatabase(config: pg.PoolConfig, onError: (error: Error) => void): Db {
  const types = new pg.TypeOverrides();
  types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (timestamp) => timestamp);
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
