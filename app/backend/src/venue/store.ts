import type { PoolPause, PoolProposal, PoolProposalTerms, SeedRecovery } from '@canton-dex/shared';
import { sql, type NotNull, type Selectable, type Transaction, type Updateable } from 'kysely';
import type { Database, Db, PoolAcceptanceCommand, PoolCreation, PoolProposalCommand } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import { toPoolPairKey } from './helpers.js';

/** Serialize the pair check and reservation for this DVV. The caller submits only after commit. */
export async function findSeedReservation(db: Transaction<Database>, requestId: string, dvv: string) {
  await sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext(${dvv}))`.execute(db);
  return db.selectFrom('pool_proposals').selectAll().where('request_id', '=', requestId).executeTakeFirst();
}

export async function saveSeedAuthorization(
  db: Transaction<Database>,
  requestId: string,
  accountId: string,
  terms: PoolProposalTerms,
  userId: string,
  command: PoolProposalCommand,
) {
  const inserted = await db
    .insertInto('pool_proposals')
    .values({
      request_id: requestId,
      operator_account_id: accountId,
      terms: JSON.stringify(terms),
      pair: toPoolPairKey(terms.base, terms.quote),
      ledger_user_id: userId,
      seed_command: JSON.stringify(command),
    })
    .onConflict((oc) => oc.doNothing())
    .returning('request_id')
    .executeTakeFirst();
  if (!inserted) throw new HttpError(409, 'The pool ID or pair is already reserved');
}

export type ProposalRow = Selectable<Database['pool_proposals']>;
export type ProposalProgress = Updateable<Database['pool_proposals']>;

export async function saveProposalProgress(db: Db, requestId: string, changes: ProposalProgress, revision?: string) {
  const update = db.updateTable('pool_proposals').set(changes).where('request_id', '=', requestId);
  // Ignore a scan overtaken by a concurrent submission.
  if (revision) await update.where(sql<boolean>`xmin::text = ${revision}`).execute();
  // Reconciliation may already have observed the proposal and its closure before submit returned.
  else if (changes.proposal_cid) await update.where('proposal_cid', 'is', null).execute();
  else await update.returning('request_id').executeTakeFirstOrThrow();
}

const openSeed = sql<boolean>`(base_allocation_cid IS NOT NULL AND base_recovery_update_id IS NULL)
                           OR (quote_allocation_cid IS NOT NULL AND quote_recovery_update_id IS NULL)`;

export function listUnresolvedProposals(db: Db, userId: string) {
  return db
    .selectFrom('pool_proposals')
    .selectAll()
    .select(sql<string>`xmin::text`.as('revision'))
    .where('ledger_user_id', '=', userId)
    .where(sql<boolean>`status IS DISTINCT FROM 'CREATED'`)
    .where(sql<boolean>`(status IN ('PENDING', 'EXPIRED') OR (status IS NULL AND NOT command_rejected) OR ${openSeed})`)
    .execute();
}

function selectOwnSeeds(db: Db, accountId: string, operator: string) {
  return db
    .selectFrom('pool_proposals')
    .selectAll()
    .where('operator_account_id', '=', accountId)
    .where(sql<boolean>`terms->>'operator' = ${operator}`);
}

export function findOwnSeed(db: Db, accountId: string, operator: string, requestId: string) {
  return selectOwnSeeds(db, accountId, operator).where('request_id', '=', requestId).executeTakeFirst();
}

export async function listOperatorSeeds(db: Db, accountId: string, operator: string) {
  const rows = await selectOwnSeeds(db, accountId, operator)
    .where(sql<boolean>`status IS DISTINCT FROM 'CREATED'`)
    .where(sql<boolean>`(status = 'EXPIRED' OR ${openSeed})`)
    .orderBy(sql`terms->>'settlementDeadline'`, 'desc')
    .execute();
  return rows.map((row) => {
    function getAllocation(side: SeedRecovery['side']) {
      const { id, amount } = row.terms[side];
      return row[`${side}_allocation_cid`] ? { id, amount, recovered: !!row[`${side}_recovery_update_id`] } : null;
    }
    return {
      requestId: row.request_id,
      settlementDeadline: row.terms.settlementDeadline,
      base: getAllocation('base'),
      quote: getAllocation('quote'),
      canWithdrawProposal: row.status === 'EXPIRED',
    };
  });
}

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
    .where('status', 'is not', null)
    .where(sql<boolean>`terms->>'operator' = ${operator} and terms->>'dvv' = ${dvv}`)
    .orderBy(sql`terms->>'settlementDeadline'`, 'desc')
    .$narrowType<{ status: NotNull }>()
    .execute();
  return rows.map(({ request_id, terms, status }) => ({ ...terms, requestId: request_id, status }));
}

export function listVenueProposals(db: Db, dvv: string, proposalCid?: string) {
  return db
    .selectFrom('pool_proposals')
    .selectAll()
    .where(sql<boolean>`terms->>'dvv' = ${dvv}`)
    .where((eb) => (proposalCid ? eb('proposal_cid', '=', proposalCid) : eb('status', '=', 'PENDING')))
    .execute();
}

/** Claim the decision before submission. An uncertain result keeps the claim until reconciliation. */
export async function saveAcceptance(db: Db, proposalCid: string, command: PoolAcceptanceCommand) {
  const claimed = await db
    .updateTable('pool_proposals')
    .set({ acceptance_command: JSON.stringify(command) })
    .where('proposal_cid', '=', proposalCid)
    .where('status', '=', 'PENDING')
    .where('acceptance_command', 'is', null)
    .returning('request_id')
    .executeTakeFirst();
  if (!claimed) throw new HttpError(409, 'This proposal is already being processed');
}

export async function savePoolCreation(db: Db, proposalCid: string, creation: PoolCreation) {
  await db
    .updateTable('pool_proposals')
    .set({ creation: JSON.stringify(creation), status: 'CREATED' })
    .where('proposal_cid', '=', proposalCid)
    .where(sql<boolean>`(status IN ('PENDING', 'EXPIRED') OR creation->>'updateId' = ${creation.updateId})`)
    .returning('request_id')
    .executeTakeFirstOrThrow();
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
