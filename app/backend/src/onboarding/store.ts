import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import pg from 'pg';
import type {
  LedgerStep,
  OnboardingApplication,
  PartySubmission,
  PartyTopology,
  ReviewDecision,
} from '@canton-dex/shared';
import type { Db } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { isExpired, requireApproval, toOnboarding, type OnboardingRow } from './model.js';
import { verifyTopologySignature } from './party-topology.js';

const PREPARATION_LIFETIME_MS = 10 * 60_000;
/** Column values that clear a review, and the issuance claimed under it. */
const NO_REVIEW = { review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]' };
const NO_ISSUANCE_CLAIM = { issuance_command_id: null, issuance_begin_offset: null, issuance_unresolved: false };

/** Selects the account's onboarding. With an ID, another account's record is simply not found. */
export function ownOnboarding(db: Db, accountId: string, id?: string) {
  const own = db.selectFrom('onboardings').selectAll().where('account_id', '=', accountId);
  return id === undefined ? own : own.where('id', '=', id);
}

export function applicationById(db: Db, id: string) {
  return db.selectFrom('onboardings').selectAll().where('id', '=', id);
}

export function listApplicationRows(db: Db) {
  return db.selectFrom('onboardings').selectAll().orderBy('created_at').orderBy('id').execute();
}

export function insertApplication(db: Db, accountId: string, application: OnboardingApplication) {
  return db
    .insertInto('onboardings')
    .values({ id: randomUUID(), account_id: accountId, application: JSON.stringify(application) })
    .onConflict((conflict) => conflict.column('account_id').doNothing())
    .returningAll()
    .executeTakeFirst();
}

export function saveReview(db: Db, id: string, operatorId: string, decision: ReviewDecision) {
  return db
    .updateTable('onboardings')
    .set({
      review_decision: decision.decision,
      reviewed_by: operatorId,
      reviewed_at: sql<string>`now()`,
      approved_pools: JSON.stringify(decision.approvedPoolIds),
      party_hint: decision.partyHint,
    })
    .where('id', '=', id)
    .where('review_decision', 'is', null)
    .returningAll()
    .executeTakeFirst();
}

export function savePreparation(db: Db, row: OnboardingRow, topology: PartyTopology) {
  // The update applies only if neither the review nor the preparation changed since this request read them.
  return db
    .updateTable('onboardings')
    .set({
      preparation_id: randomUUID(),
      topology: JSON.stringify(topology),
      party_status: 'PREPARED',
      preparation_expires_at: new Date(Date.now() + PREPARATION_LIFETIME_MS).toISOString(),
    })
    .where('id', '=', row.id)
    .where('party_signature', 'is', null)
    .where('review_decision', '=', 'APPROVED')
    .where('reviewed_at', '=', row.reviewed_at)
    .where('preparation_id', row.preparation_id === null ? 'is' : '=', row.preparation_id)
    .returningAll()
    .executeTakeFirst();
}

/** Takes the row lock before verifying the submission and reserving the next attempt. */
export async function reserveRegistration(db: Db, accountId: string, id: string, submission: PartySubmission) {
  try {
    return await db.transaction().execute(async (trx) => {
      const row = await ownOnboarding(trx, accountId, id).forUpdate().executeTakeFirst();
      if (!row) throw new NotFound();
      const onboarding = toOnboarding(row);
      requireApproval(onboarding);
      const { party } = onboarding;
      if (party?.preparationId !== submission.preparationId)
        throw new HttpError(409, 'This preparation is no longer current');
      if (party.status === 'CONFLICT' || party.status === 'REJECTED')
        throw new HttpError(409, 'This party preparation was rejected');
      if (party.status === 'PREPARED' && isExpired(party.expiresAt)) {
        throw new HttpError(409, 'The party preparation expired. Prepare it again before signing.');
      }
      if (submission.signature) verifyTopologySignature(party, submission.signature);
      if (party.status === 'CONFIRMED' || party.status === 'SUBMITTING') return;
      const signature = row.party_signature ?? submission.signature;
      if (!signature) throw new HttpError(400, 'Sign the prepared topology before submitting it', 'INVALID_REQUEST');
      const allocationAttempt = (row.registration_attempts ?? 0) + 1;
      await trx
        .updateTable('onboardings')
        .set({ party_signature: signature, registration_attempts: allocationAttempt, party_status: 'SUBMITTING' })
        .where('id', '=', id)
        .execute();
      return allocationAttempt;
    });
  } catch (error) {
    // The unique index on the signed party ID reports a party that another application reserved first.
    if (error instanceof pg.DatabaseError && error.code === '23505') {
      throw new HttpError(409, 'This party is already reserved for another application');
    }
    throw error;
  }
}

function pendingRegistration(db: Db, row: OnboardingRow) {
  return db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('preparation_id', '=', row.preparation_id)
    .where('party_status', 'in', ['SUBMITTING', 'UNRESOLVED']);
}

/** A late error cannot release a registration claimed by a subsequent attempt. */
export function saveRegistrationFailure(db: Db, row: OnboardingRow, status: 'REJECTED' | 'CONFLICT' | 'UNRESOLVED') {
  return pendingRegistration(db, row)
    .where('registration_attempts', '=', row.registration_attempts)
    .set(
      status === 'REJECTED'
        ? { party_status: status, party_signature: null, registration_attempts: null }
        : { party_status: status },
    )
    .execute();
}

export function confirmRegistration(db: Db, row: OnboardingRow, partyId: string, accountId: string) {
  return db.transaction().execute(async (trx) => {
    const confirmed = await pendingRegistration(trx, row)
      .set({ party_status: 'CONFIRMED' })
      .returning('id')
      .executeTakeFirst();
    if (!confirmed) return;
    const bound = await trx
      .updateTable('accounts')
      .set({ party_id: partyId })
      .where('id', '=', accountId)
      .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', partyId)]))
      .returning('id')
      .executeTakeFirst();
    if (!bound) throw new HttpError(409, 'This account already has a different party');
  });
}

export async function claimIssuance(db: Db, row: OnboardingRow, ledgerEnd: number | undefined) {
  const unclaimed = db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('issuance_command_id', 'is', null)
    .where('review_decision', '=', 'APPROVED')
    .where('reviewed_at', '=', row.reviewed_at);
  if (ledgerEnd === undefined) {
    await unclaimed.set({ issuance_unresolved: true }).execute();
    return;
  }
  return unclaimed
    .set({ issuance_command_id: randomUUID(), issuance_begin_offset: String(ledgerEnd), issuance_unresolved: false })
    .returningAll()
    .executeTakeFirst();
}

export function issuanceClaim(db: Db, id: string, commandId: string, beginOffset: number) {
  const thisClaim = db
    .updateTable('onboardings')
    .where('id', '=', id)
    .where('issuance_command_id', '=', commandId)
    .where('ledger_steps', 'is', null);
  return {
    // History before a checked offset holds no such command, so a later attempt starts its search there.
    saveCheckedOffset: async (checkedOffset: number) => {
      if (!Number.isSafeInteger(checkedOffset) || checkedOffset < beginOffset)
        throw new Error('Invalid checked issuance offset');
      const advanced = await thisClaim
        .where('issuance_begin_offset', '<=', String(checkedOffset))
        .set({ issuance_begin_offset: String(checkedOffset) })
        .returning('id')
        .executeTakeFirst();
      if (!advanced) throw new HttpError(409, 'This issuance claim has changed');
    },
    clearReview: () => thisClaim.set({ ...NO_REVIEW, ...NO_ISSUANCE_CLAIM }).execute(),
    markUnresolved: () => thisClaim.set({ issuance_unresolved: true }).execute(),
    saveSteps: (steps: LedgerStep[]) =>
      thisClaim.set({ ledger_steps: JSON.stringify(steps), issuance_unresolved: false }).execute(),
  };
}
