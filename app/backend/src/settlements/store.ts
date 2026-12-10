import { sql } from 'kysely';
import type { Db, SettlementKind, StoredSettlementResult } from '../platform/database.js';
import type { SettlementAttempt } from './settlement-engine.js';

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

export async function insertSettlement(
  db: Db,
  kind: SettlementKind,
  attempt: SettlementAttempt<unknown>,
  swapInputAllocation?: string,
) {
  await db
    .insertInto('settlements')
    .values({
      kind,
      pool_id: attempt.poolId,
      command_id: attempt.commandId,
      operator_party: attempt.operator,
      begin_offset: String(attempt.beginOffset),
      swap_input_allocation: swapInputAllocation,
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

export async function saveSettlementResult(db: Db, commandId: string, result: StoredSettlementResult) {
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
