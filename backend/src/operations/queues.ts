import { sql, type Kysely } from 'kysely';
import type { Database } from '../platform/database.js';
import { NotFound } from '../platform/errors.js';
import type { Family } from '../platform/families.js';
import { isoInstant } from '../platform/time.js';

/** A connection or an open transaction. */
type Executor = Kysely<Database>;

/** A new family queue's batch size, capped by the configured maximum. */
const DEFAULT_BATCH_SIZE = 5;

export function initialBatchSize(maxBatchSize: number): number {
  return Math.min(DEFAULT_BATCH_SIZE, maxBatchSize);
}

/** Locks the pool row before queue or request rows, ordering pause and dispatch decisions. */
export async function lockPool(trx: Executor, poolId: string): Promise<string | null> {
  const {
    rows: [row],
  } = await sql<{ paused_at: string | null }>`SELECT paused_at FROM pools
    WHERE pool_id=${poolId} FOR UPDATE`.execute(trx);
  if (!row) throw new NotFound();
  return row.paused_at === null ? null : isoInstant(row.paused_at);
}

/** Locks the pool row, then its queue row, matching admission, policy changes and settlement. */
export async function lockPoolQueue(trx: Executor, poolId: string): Promise<void> {
  await lockPool(trx, poolId);
  await lockQueueRow(trx, poolId);
}

async function lockQueueRow(trx: Executor, poolId: string): Promise<void> {
  const {
    rows: [row],
  } = await sql<{ pool_id: string }>`SELECT pool_id FROM pool_queues
    WHERE pool_id=${poolId} FOR UPDATE`.execute(trx);
  if (!row) throw new Error(`Pool ${poolId} has no settlement queue`);
}

/**
 * Locks the pool and queue before admission locks the request row, matching settlement's lock
 * order. Creates the pool queue and family queue on first use.
 */
export async function lockForAdmission(
  trx: Executor,
  poolId: string,
  family: Family,
  maxBatchSize: number,
): Promise<string | null> {
  const pausedAt = await lockPool(trx, poolId);
  await sql`INSERT INTO pool_queues(pool_id) VALUES(${poolId}) ON CONFLICT DO NOTHING`.execute(trx);
  await lockQueueRow(trx, poolId);
  await sql`INSERT INTO pool_request_queues(pool_id,family,batch_size)
    VALUES(${poolId},${family},${initialBatchSize(maxBatchSize)}) ON CONFLICT DO NOTHING`.execute(trx);
  return pausedAt;
}

/** Increments and returns the family's arrival sequence. */
export async function nextArrival(trx: Executor, poolId: string, family: Family): Promise<bigint> {
  const row = await trx
    .updateTable('pool_request_queues')
    .set((eb) => ({ next_sequence: eb('next_sequence', '+', 1n) }))
    .where('pool_id', '=', poolId)
    .where('family', '=', family)
    .returning('next_sequence')
    .executeTakeFirstOrThrow();
  return row.next_sequence;
}

/** Clears the family's block so automatic selection can retry it. */
export async function unblockFamily(trx: Executor, poolId: string, family: Family): Promise<void> {
  await sql`UPDATE pool_request_queues SET blocked_version=NULL WHERE pool_id=${poolId} AND family=${family}`.execute(
    trx,
  );
}
