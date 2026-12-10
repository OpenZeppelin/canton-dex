import { sql } from 'kysely';
import type { Database, Db, SettlementAttemptResult } from '../platform/database.js';
import type { SettlementAttempt } from './settlement-engine.js';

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
