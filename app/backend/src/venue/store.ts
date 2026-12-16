import type { PoolPause, PoolProposal } from '@canton-dex/shared';
import { sql } from 'kysely';
import type { Db } from '../platform/database.js';

export async function listOperatorProposals(
  db: Db,
  accountId: string,
  operator: string,
  dvv: string,
): Promise<PoolProposal[]> {
  const rows = await db
    .selectFrom('pool_proposals')
    .select(['request_id', 'terms', 'status'])
    .where('operator_account_id', '=', accountId)
    .where(sql<boolean>`terms->>'operator' = ${operator} and terms->>'dvv' = ${dvv}`)
    .orderBy(sql`terms->>'settlementDeadline'`, 'desc')
    .execute();
  return rows.map(({ request_id, terms, status }) => ({ ...terms, requestId: request_id, status }));
}

/** Saves the pool's pause and returns it. */
export async function savePoolPause(db: Db, pause: PoolPause): Promise<PoolPause> {
  if (pause.paused)
    await db
      .insertInto('paused_pools')
      .values({ pool_id: pause.poolId })
      .onConflict((oc) => oc.doNothing())
      .execute();
  else await db.deleteFrom('paused_pools').where('pool_id', '=', pause.poolId).execute();
  return pause;
}

/** The IDs of the paused pools. */
export async function loadPausedPoolIds(db: Db): Promise<ReadonlySet<string>> {
  const rows = await db.selectFrom('paused_pools').select('pool_id').execute();
  return new Set(rows.map(({ pool_id }) => pool_id));
}

/** Whether the operator paused the pool. */
export async function isPoolPaused(db: Db, poolId: string): Promise<boolean> {
  return Boolean(
    await db.selectFrom('paused_pools').select('pool_id').where('pool_id', '=', poolId).executeTakeFirst(),
  );
}

/**
 * Whether the pool of the row under `alias`, a table alias or name, runs. The backend opens no settlement attempt and
 * starts no fund return in a paused pool.
 */
export const isPoolRunning = (alias: string) =>
  sql<boolean>`not exists (select from paused_pools p where p.pool_id = ${sql.ref(`${alias}.pool_id`)})`;
