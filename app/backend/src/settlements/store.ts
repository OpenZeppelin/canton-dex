import { MAX_SETTLEMENT_DEFERRALS } from '@canton-dex/shared';
import { sql } from 'kysely';
import pg from 'pg';
import type { Database, DeferralColumns, Db, SettlementAttemptResult } from '../platform/database.js';
import type { DryRunSkip } from './dry-run.js';
import type { SettlementAttempt } from './settlement-engine.js';

/** How long the settlement dry run defers a request before it dry-runs the request again. */
export const DEFERRAL_SECONDS = 10;

/** The request tables, keyed by `id` and linked to their attempt by `settlement_id`, with the deferral columns. */
type DeferrableTable = {
  [T in keyof Database]: Database[T] extends DeferralColumns & { id: string; settlement_id: unknown } ? T : never;
}[keyof Database];

/** Whether the request row under the alias is due: the dry run never deferred it, or its retry time has come. */
export const isRetryDue = (alias: string) =>
  sql<boolean>`coalesce(${sql.ref(`${alias}.deferred_until`)} <= now(), true)`;

/**
 * Defers each skipped request that no attempt holds until its retry time, and returns those it deferred. It does not
 * defer an expired request, one already deferred `MAX_SETTLEMENT_DEFERRALS` times, or one whose retry would leave less
 * than another deferral period before its deadline for the retried attempt to reach the pool: the pool then settles or
 * skips those.
 */
export async function deferSkippedRequests<Request>(
  db: Db,
  table: DeferrableTable,
  skipped: readonly DryRunSkip<Request>[],
  getDeferral: (request: Request) => { requestId: string; deadline: string },
) {
  const retryAt = sql<string>`now() + make_interval(secs => ${DEFERRAL_SECONDS})`;
  const deferrable = skipped.filter(({ reason }) => reason !== 'Expired');
  const deferred = await Promise.all(
    deferrable.map(({ request, reason }) => {
      const { requestId, deadline } = getDeferral(request);
      return db
        .updateTable(table)
        .set({ deferred_until: retryAt, deferral_reason: reason, settlement_deferrals: sql`settlement_deferrals + 1` })
        .where('id', '=', requestId)
        .where('settlement_id', 'is', null)
        .where('settlement_deferrals', '<', MAX_SETTLEMENT_DEFERRALS)
        .where(sql<boolean>`${retryAt} <= ${deadline}::timestamptz - make_interval(secs => ${DEFERRAL_SECONDS})`)
        .returning('id')
        .executeTakeFirst();
    }),
  );
  return deferrable.filter((_, index) => deferred[index]).map(({ request }) => request);
}

export async function insertSettlement(
  db: Db,
  kind: Database['settlements']['kind'],
  attempt: SettlementAttempt<unknown>,
) {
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

export async function saveSettlementResult(db: Db, commandId: string, result: SettlementAttemptResult) {
  await db
    .updateTable('settlements')
    .set({ result: JSON.stringify(result) })
    .where('command_id', '=', commandId)
    .execute();
}

const toSettlementPoolLockKey = (poolId: string) =>
  sql`hashtextextended(current_schema() || '.' || ${poolId}::text, 0)`;

/**
 * Each pass takes the same lock for a pool because all request kinds use its ledger state.
 * The session lock lets each checkpoint commit before the next ledger call.
 */
export function runWithSettlementPoolLock(db: Db, poolId: string, settle: (connection: Db) => Promise<void>) {
  return db.connection().execute(async (connection) => {
    const key = toSettlementPoolLockKey(poolId);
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

/** A pass may wait on one ledger call, so a pause waits this long for it. */
const SETTLEMENT_PASS_WAIT_SECONDS = 90;

/** Waits until no settlement pass of the pool runs, or until the wait ends while one still runs. */
export async function waitForSettlementPass(db: Db, poolId: string): Promise<'finished' | 'still-running'> {
  try {
    await db.transaction().execute(async (trx) => {
      await sql`select set_config('lock_timeout', ${`${String(SETTLEMENT_PASS_WAIT_SECONDS)}s`}, true)`.execute(trx);
      await sql`select pg_advisory_xact_lock(${toSettlementPoolLockKey(poolId)})`.execute(trx);
    });
    return 'finished';
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code === '55P03') return 'still-running';
    throw error;
  }
}
