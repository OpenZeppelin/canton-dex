import { readFile } from 'node:fs/promises';
import { Kysely, PostgresDialect, sql, type ColumnType, type Generated, type GeneratedAlways } from 'kysely';
import pg from 'pg';
import type {
  CancelReason,
  Decision,
  DepositPreparation,
  LiquidityRequestKind,
  LiquidityRequestResult,
  LedgerStep,
  OnboardingApplication,
  PartyRegistrationBlock,
  PartyStatus,
  PartyTopology,
  PoolProposalTerms,
  PublishedProposalStatus,
  Role,
  SettlementId,
  SnapPreparation,
  SnapSwapPreparation,
  SwapTerms,
  WithdrawalPreparation,
} from '@canton-dex/shared';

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
  registration_block: Nullable<PartyRegistrationBlock>;
  issuance_command_id: Nullable<string>;
  issuance_begin_offset: Nullable<string>;
  issuance_unresolved: Generated<boolean>;
  ledger_steps: NullableJson<LedgerStep[]>;
}

/** A prepared liquidity request, the ledger offset to search its exercise from and its settlement ID. */
export interface StoredRequestPreparation<P, K extends LiquidityRequestKind = LiquidityRequestKind> {
  preparation: P;
  beginOffset: number;
  settlementId: SettlementId<K>;
}

/** Where Canton recorded the request choice and the three allocations it returned. */
export interface RecordedLiquidityRequest {
  updateId: string;
  ledgerOffset: number;
  nodeId: number;
  baseAllocation: string;
  quoteAllocation: string;
  lpAllocation: string;
}

export type SettlementKind = LiquidityRequestKind | 'swap';

/** Why the pool skipped a request: `SkipReason` in `app/contracts/daml/Lib/Tokens.daml`. */
export const SKIP_REASONS = [
  'BelowMinOut',
  'BelowMinLpOut',
  'RatioOutOfBand',
  'BelowMinPayout',
  'OutputNotPositive',
  'ExceedsSupply',
  'Expired',
  'AccessMismatch',
  'TermsInvalid',
  'AllocationMismatch',
  'TraderNotDistinct',
] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

/**
 * A skip reason from a newer pool package that this backend does not know yet. The settlement still closes, and the
 * backend returns the request's funds as it does for a missed limit.
 */
export type RecordedSkipReason = SkipReason | 'Unknown';

/** How the pool settled one request of an attempt: its receipt and what it moved, or why it skipped the request. */
export type PoolRequestResult =
  | (Extract<LiquidityRequestResult, { outcome: 'settled' }> & { receiptCid: string })
  | { outcome: 'skipped'; reason: RecordedSkipReason };

/**
 * Ledger evidence that a request's grant ended or, while its deadline was far enough away that the pool had to read it,
 * one of its allocations was archived. Either aborts any attempt that includes the request.
 */
export interface RequestRejection {
  outcome: 'grant-archived' | 'grant-inactive' | 'allocation-archived';
  contractId: string;
  ledgerOffset: number;
}

/** The stored result of one request's settlement. */
export type RequestSettlementResult = PoolRequestResult | RequestRejection;

/** The result of a request that closed without settling, whose locked funds the backend returns. */
export type UnsettledRequestResult = Exclude<RequestSettlementResult, { outcome: 'settled' }>;

/** How an attempt ended: its command committed, or ledger evidence rules out a commit through `ledgerOffset`. */
export type SettlementAttemptResult =
  | { outcome: 'committed'; updateId: string; stateCid: string }
  | { outcome: 'rejected'; ledgerOffset: number };

/**
 * An attempt's result with the result of its requests by request ID. A committed attempt has one for every request.
 * A rejected attempt has one for each request it rejected; the others go back to the queue.
 */
export type ClosedSettlementAttempt =
  | (Extract<SettlementAttemptResult, { outcome: 'committed' }> & { requestResults: Record<string, PoolRequestResult> })
  | (Extract<SettlementAttemptResult, { outcome: 'rejected' }> & { requestResults: Record<string, RequestRejection> });

export type SwapSettlementResult =
  | (RequestRejection & { outcome: 'grant-archived' | 'grant-inactive' })
  | { outcome: 'settled'; updateId: string; receiptCid: string; stateCid: string; amountOut: string }
  | { outcome: 'skipped'; updateId: string; stateCid: string; configCid: string; reason: RecordedSkipReason }
  | { outcome: 'returned'; updateId: string }
  | { outcome: 'allocation-inactive'; contractId: string; ledgerOffset: number };

export interface ClosedSwapAttempt {
  outcome: 'committed' | 'rejected';
  requestResults: Record<string, SwapSettlementResult>;
}

export type StoredSettlementResult = SettlementAttemptResult | ClosedSwapAttempt;

/** The preparation each request kind stores. */
export interface StoredRequestPreparations {
  deposit: StoredRequestPreparation<DepositPreparation, 'deposit'>;
  withdrawal: StoredRequestPreparation<WithdrawalPreparation, 'withdrawal'>;
}

/**
 * The columns with which the settlement dry run defers a request of any kind: for the reason the pool would skip it,
 * or for `OutOfRange`, on which the pool would abort the attempt.
 */
export interface DeferralColumns {
  deferred_until: Nullable<string>;
  deferral_reason: Nullable<SkipReason | 'OutOfRange'>;
  settlement_deferrals: Generated<number>;
}

export interface DepositRequestsTable extends DeferralColumns {
  id: string;
  trader_account_id: string;
  pool_id: string;
  base_amount: string;
  quote_amount: string;
  preparation: Json<StoredRequestPreparations['deposit']>;
  confirmation: NullableJson<RecordedLiquidityRequest>;
  confirm_after: Nullable<string>;
  record_check_failures: Generated<number>;
  settlement_id: Nullable<string>;
  settlement_result: NullableJson<RequestSettlementResult>;
  return_funds_after: Nullable<string>;
  fund_return_failures: Generated<number>;
  created_at: Generated<string>;
}

export interface WithdrawalRequestsTable extends DeferralColumns {
  id: string;
  trader_account_id: string;
  pool_id: string;
  lp_amount: string;
  tolerance_bps: number;
  preparation: Json<StoredRequestPreparations['withdrawal']>;
  confirmation: NullableJson<RecordedLiquidityRequest>;
  confirm_after: Nullable<string>;
  record_check_failures: Generated<number>;
  settlement_id: Nullable<string>;
  settlement_result: NullableJson<RequestSettlementResult>;
  return_funds_after: Nullable<string>;
  fund_return_failures: Generated<number>;
  created_at: Generated<string>;
}

export interface SwapRequestsTable extends DeferralColumns {
  input_allocation: string;
  output_allocation: string;
  trader_party: string;
  pool_id: string;
  grant_id: string;
  terms: Json<SwapTerms>;
  swap_id: string;
  update_id: string;
  ledger_offset: string;
  node_id: number;
  created_at: string;
  input_withdrawal_update_id: Nullable<string>;
  output_withdrawal_update_id: Nullable<string>;
  input_recovery_preparation: NullableJson<SnapPreparation>;
  output_recovery_preparation: NullableJson<SnapPreparation>;
  settlement_id: Nullable<string>;
  cancel_reason: Nullable<CancelReason>;
}

interface SettlementsTable {
  kind: SettlementKind;
  pool_id: string;
  command_id: string;
  operator_party: string;
  begin_offset: string;
  result: NullableJson<StoredSettlementResult>;
  created_at: Generated<string>;
}

interface PausedPoolsTable {
  pool_id: string;
}

export interface PoolProposalCommand {
  commandId: string;
  beginOffset: number;
}

export interface PoolAcceptanceCommand extends PoolProposalCommand {
  accountId: string;
  dvv: string;
  reviewId: string;
  /** Commands stored before rejection was available were all acceptances. */
  decision?: 'accept' | 'reject';
  /** The review expired before submission or Canton rejected the command. */
  rejected?: true;
}

export interface PoolCreation {
  updateId: string;
  offset: number;
  nodeId: number;
  poolCid: string;
  configCid: string;
  stateCid: string;
  receiptCid: string;
}

export interface Database {
  accounts: AccountsTable;
  swap_snap_preparations: {
    trader_party: string;
    grant_cid: string;
    request_id: string;
    preparation: Json<SnapSwapPreparation>;
  };
  onboardings: OnboardingsTable;
  deposit_requests: DepositRequestsTable;
  settlements: SettlementsTable;
  swap_requests: SwapRequestsTable;
  swap_history_cursors: { dvv: string; ledger_offset: string };
  withdrawal_requests: WithdrawalRequestsTable;
  paused_pools: PausedPoolsTable;
  pool_proposals: {
    request_id: string;
    operator_account_id: string;
    terms: Json<PoolProposalTerms>;
    pair: string;
    ledger_user_id: string;
    seed_command: Json<PoolProposalCommand>;
    publish_by: Nullable<string>;
    base_allocation_cid: Nullable<string>;
    quote_allocation_cid: Nullable<string>;
    proposal_command: NullableJson<PoolProposalCommand>;
    command_rejected: Generated<boolean>;
    proposal_cid: Nullable<string>;
    acceptance_command: NullableJson<PoolAcceptanceCommand>;
    creation: NullableJson<PoolCreation>;
    base_recovery_update_id: Nullable<string>;
    quote_recovery_update_id: Nullable<string>;
    open_seed: GeneratedAlways<boolean>;
    status: Nullable<PublishedProposalStatus>;
  };
}

export type Db = Kysely<Database>;

const POOL_SIZE = 8;
const CONNECTION_TIMEOUT_MS = 30_000;

/**
 * Creates a PostgreSQL pool that uses UTC. Timestamps stay as text so updates can match the exact microsecond.
 * Idle connection errors go to `onError`. Call `db.destroy()` to close the pool.
 */
export function createDatabase(config: pg.PoolConfig, onError: (error: Error) => void): Db {
  const types = new pg.TypeOverrides();
  types.setTypeParser(pg.types.builtins.TIMESTAMPTZ, (timestamp) => timestamp);
  const pool = new pg.Pool({
    ...config,
    max: POOL_SIZE,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    options: `${config.options ?? ''} -c TimeZone=UTC`,
    types,
  });
  pool.on('error', onError);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/** Runs `schema.sql`, which skips the tables and indexes that already exist, so that each start can run it. */
export async function ensureSchema(db: Kysely<Database>): Promise<void> {
  await sql.raw(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8')).execute(db);
}
