import { DEFERRAL_SECONDS, MAX_SETTLEMENT_DEFERRALS, type CancelReason } from '@canton-dex/shared';
import { sql } from 'kysely';
import type {
  Database,
  Db,
  DeferralColumns,
  SettlementKind,
  RecordedSkipReason,
  StoredSettlementResult,
} from '../platform/database.js';
import type { DryRunSkip } from './dry-run.js';
import type { SettlementAttempt } from './settlement-engine.js';

/**
 * The reason under which the backend returns the funds of a request the pool skipped: a deadline, access or terms the
 * request failed, or else `Limit`, a signed limit the pool state missed. Swaps skip only for a limit, a deadline, access
 * or terms.
 */
export const SKIP_CANCEL_REASONS = {
  BelowMinOut: 'Limit',
  BelowMinLpOut: 'Limit',
  RatioOutOfBand: 'Limit',
  BelowMinPayout: 'Limit',
  OutputNotPositive: 'Limit',
  ExceedsSupply: 'Limit',
  Expired: 'Deadline',
  AccessMismatch: 'Access',
  TermsInvalid: 'Terms',
  AllocationMismatch: 'Terms',
  TraderNotDistinct: 'Terms',
  Unknown: 'Limit',
} as const satisfies Record<RecordedSkipReason, CancelReason>;

/** The request tables linked to their attempt by `settlement_id` with the deferral columns. */
type DeferrableTable = {
  [T in keyof Database]: Database[T] extends DeferralColumns & { settlement_id: unknown } ? T : never;
}[keyof Database];

/** Whether the request row under the alias is due: the dry run never deferred it, or its retry time has come. */
export const isRetryDue = (alias: string) =>
  sql<boolean>`coalesce(${sql.ref(`${alias}.deferred_until`)} <= now(), true)`;

/**
 * Defers each skipped request that no attempt holds until its retry time, and returns those it deferred. It does not
 * defer an expired request, one already deferred `MAX_SETTLEMENT_DEFERRALS` times, or one whose retry would leave less
 * than another deferral period before its deadline for the retried attempt to reach the pool: the pool then settles or
 * skips those. An `OutOfRange` request has neither limit and uses up none of its deferrals, because the pool would
 * abort the attempt on it: it stays deferred until the pool state lets its amounts fit or its deadline passes, when the
 * pool skips it as expired before any arithmetic. With `limitOutOfRange` it has both limits like any other skip, and
 * the caller keeps the ones this function no longer defers away from the pool.
 */
export async function deferSkippedRequests<Request>(
  db: Db,
  table: DeferrableTable,
  skipped: readonly DryRunSkip<Request>[],
  getDeferral: (request: Request) => { requestId: string; deadline: string },
  { key = 'id', limitOutOfRange = false }: { key?: 'id' | 'input_allocation'; limitOutOfRange?: boolean } = {},
) {
  const retryAt = sql<string>`now() + make_interval(secs => ${DEFERRAL_SECONDS})`;
  const deferrable = skipped.filter(({ reason }) => reason !== 'Expired');
  const deferred = await Promise.all(
    deferrable.map(({ request, reason }) => {
      const { requestId, deadline } = getDeferral(request);
      const limited = limitOutOfRange || reason !== 'OutOfRange';
      return db
        .updateTable(table)
        .set({
          deferred_until: retryAt,
          deferral_reason: reason,
          ...(limited && { settlement_deferrals: sql`settlement_deferrals + 1` }),
        })
        .where(key, '=', requestId)
        .where('settlement_id', 'is', null)
        .$if(limited, (query) =>
          query
            .where('settlement_deferrals', '<', MAX_SETTLEMENT_DEFERRALS)
            .where(sql<boolean>`${retryAt} <= ${deadline}::timestamptz - make_interval(secs => ${DEFERRAL_SECONDS})`),
        )
        .returning(key)
        .executeTakeFirst();
    }),
  );
  return deferrable.filter((_, index) => deferred[index]).map(({ request }) => request);
}

export async function hasSettlementTurn(
  db: Db,
  poolId: string,
  kind: SettlementKind,
  hasOtherReady: () => Promise<boolean>,
) {
  const row = await db
    .selectFrom('settlements')
    .select('kind')
    .where('pool_id', '=', poolId)
    .orderBy('created_at', 'desc')
    .orderBy('command_id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return !row || (row.kind === 'swap') !== (kind === 'swap') || !(await hasOtherReady());
}

export async function insertSettlementRow(db: Db, kind: SettlementKind, attempt: SettlementAttempt<unknown>) {
  await db
    .insertInto('settlements')
    .values({
      kind,
      pool_id: attempt.poolId,
      command_id: attempt.commandId,
      operator_party: attempt.operator,
      begin_offset: String(attempt.beginOffset),
    })
    .execute();
}

export async function saveSettlementOffset(db: Db, commandId: string, offset: number) {
  await db
    .updateTable('settlements')
    .set({ begin_offset: String(offset) })
    .where('command_id', '=', commandId)
    .execute();
}

export async function saveSettlementRowResult(db: Db, commandId: string, result: StoredSettlementResult) {
  await db
    .updateTable('settlements')
    .set({ result: JSON.stringify(result) })
    .where('command_id', '=', commandId)
    .execute();
}

/**
 * Each pass takes the same lock for a pool because all request kinds use its ledger state.
 * The session lock lets each checkpoint commit before the next ledger call.
 */
export function runWithSettlementPoolLock(db: Db, poolId: string, settle: (connection: Db) => Promise<void>) {
  return db.connection().execute(async (connection) => {
    const key = sql`hashtextextended(current_schema() || '.' || ${poolId}::text, 0)`;
    const { rows } = await sql<{ acquired: boolean }>`select pg_try_advisory_lock(${key}) as acquired`.execute(
      connection,
    );
    if (!rows[0]?.acquired) return;
    try {
      await settle(connection);
    } finally {
      await sql`select pg_advisory_unlock(${key})`.execute(connection);
    }
  });
}
