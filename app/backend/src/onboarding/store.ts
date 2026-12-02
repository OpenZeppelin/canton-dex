import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import pg from 'pg';
import {
  preparationTimeRemaining,
  type LedgerStep,
  type Onboarding,
  type OnboardingApplication,
  type OnboardingStatus,
  type PartyRegistrationBlock,
  type PartySubmission,
  type PartyTopology,
  type Review,
  type ReviewDecision,
} from '@canton-dex/shared';
import type { Db, OnboardingsTable } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { verifyTopologySignature } from './party-topology.js';

const PREPARATION_LIFETIME_MS = 10 * 60_000;
/** Column values that clear a review, and the issuance claimed under it. */
const NO_REVIEW = { review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]' };
const NO_ISSUANCE_CLAIM = { issuance_command_id: null, issuance_begin_offset: null, issuance_unresolved: false };

export type OnboardingRow = Selectable<OnboardingsTable>;

/** Formats PostgreSQL UTC `timestamptz` text, such as `2026-09-23 10:11:12.1234+00`, as an ISO instant. */
function isoInstant(timestamptz: string): string {
  const [, date, time, fraction = ''] =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/.exec(timestamptz) ?? [];
  if (!date || !time) throw new Error(`Unexpected PostgreSQL timestamp ${timestamptz}`);
  const digits = fraction.replace(/0+$/, '');
  return `${date}T${time}${digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`}Z`;
}

/** Derives the public status from the review decision, party registration and recorded grants. */
function onboardingStatus(row: OnboardingRow): OnboardingStatus {
  const { review_decision: decision, party_status: partyStatus } = row;
  if (decision === null) return partyStatus === 'CONFIRMED' ? 'AWAITING_REVIEW' : 'AWAITING_REVIEW_AND_PARTY';
  if (decision === 'REJECTED') return 'REJECTED';
  if (row.ledger_steps) return 'COMPLETED';
  if (partyStatus === null || partyStatus === 'PREPARED') return 'AWAITING_PARTY';
  if (partyStatus !== 'CONFIRMED') return `PARTY_${partyStatus}`;
  if (row.issuance_unresolved) return 'LEDGER_UNRESOLVED';
  return row.issuance_command_id ? 'LEDGER_SUBMITTING' : 'LEDGER_PENDING';
}

/** An ASCII party hint suggested from the legal name, within the approved hint syntax. */
function suggestPartyHint(legalName: string): string {
  const name = legalName
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `dex_${name || 'trader'}`.slice(0, 64);
}

/** Builds the API record. `schema.sql` guarantees that each group of columns read here is set together. */
export function toOnboarding(row: OnboardingRow): Onboarding {
  return {
    id: row.id,
    accountId: row.account_id,
    application: row.application,
    status: onboardingStatus(row),
    createdAt: isoInstant(row.created_at),
    review:
      row.review_decision && row.reviewed_by && row.reviewed_at
        ? {
            decision: row.review_decision,
            approvedPoolIds: row.approved_pools,
            partyHint: row.party_hint,
            reviewedBy: row.reviewed_by,
            reviewedAt: isoInstant(row.reviewed_at),
          }
        : null,
    party:
      row.topology && row.preparation_id && row.preparation_expires_at && row.party_status
        ? {
            ...row.topology,
            preparationId: row.preparation_id,
            expiresAt: isoInstant(row.preparation_expires_at),
            status: row.party_status,
            ...(row.registration_block && { registrationBlock: row.registration_block }),
          }
        : null,
    ledgerSteps: row.ledger_steps ?? [],
    suggestedPartyHint:
      (row.party_status === 'CONFIRMED' && row.party_hint) || suggestPartyHint(row.application.legalName),
  };
}

/** Selects the account's onboarding. With an ID, another account's record is simply not found. */
export function ownOnboarding(db: Db, accountId: string, id?: string) {
  const own = db.selectFrom('onboardings').selectAll().where('account_id', '=', accountId);
  return id === undefined ? own : own.where('id', '=', id);
}

/** Selects an application by ID across accounts. The caller must authorize access. */
export function applicationById(db: Db, id: string) {
  return db.selectFrom('onboardings').selectAll().where('id', '=', id);
}

/** Lists every application in submission order, with IDs breaking timestamp ties. */
export function listApplicationRows(db: Db) {
  return db.selectFrom('onboardings').selectAll().orderBy('created_at').orderBy('id').execute();
}

/** Returns the new row, or undefined if this account already has an application. */
export function insertApplication(db: Db, accountId: string, application: OnboardingApplication) {
  return db
    .insertInto('onboardings')
    .values({ id: randomUUID(), account_id: accountId, application: JSON.stringify(application) })
    .onConflict((conflict) => conflict.column('account_id').doNothing())
    .returningAll()
    .executeTakeFirst();
}

/** Records the first decision. Returns undefined if the application is missing or already has a review. */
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

/**
 * Saves the unsigned topology for the approval and preparation in `row`. Returns undefined if that
 * approval or preparation is no longer current or another request has already saved a signature.
 */
export function savePreparation(db: Db, row: OnboardingRow, topology: PartyTopology) {
  return db
    .updateTable('onboardings')
    .set({
      preparation_id: randomUUID(),
      topology: JSON.stringify(topology),
      party_status: 'PREPARED',
      registration_block: null,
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

/** Returns the approved review, or throws a 409 if the application is pending or rejected. */
export function requireApproval(onboarding: Onboarding): Review {
  if (onboarding.review?.decision !== 'APPROVED')
    throw new HttpError(409, 'The venue must approve this application first');
  return onboarding.review;
}

/**
 * Locks the trader's application while checking the preparation and saving the signature.
 * Returns the attempt number allowed to allocate the party, or undefined if it is already submitting or confirmed.
 */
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
      if (party.status === 'PREPARED' && preparationTimeRemaining(party.expiresAt, Date.now()) <= 0) {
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

/** Limits updates to the same preparation while its registration is submitting or unresolved. */
function pendingRegistration(db: Db, row: OnboardingRow) {
  return db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('preparation_id', '=', row.preparation_id)
    .where('party_status', 'in', ['SUBMITTING', 'UNRESOLVED']);
}

/** Records a failure only for the current attempt. A rejection releases its signature so the trader can prepare again. */
export function saveRegistrationFailure(
  db: Db,
  row: OnboardingRow,
  status: 'REJECTED' | 'CONFLICT' | 'UNRESOLVED',
  block?: PartyRegistrationBlock,
) {
  return pendingRegistration(db, row)
    .where('registration_attempts', '=', row.registration_attempts)
    .set(
      status === 'REJECTED'
        ? {
            party_status: status,
            registration_block: block ?? null,
            party_signature: null,
            registration_attempts: null,
          }
        : { party_status: status },
    )
    .execute();
}

/**
 * Confirms the pending preparation and binds the party to the account in one transaction.
 * An existing binding to a different party rolls back the confirmation.
 */
export function confirmRegistration(db: Db, row: OnboardingRow, partyId: string) {
  return db.transaction().execute(async (trx) => {
    const confirmed = await pendingRegistration(trx, row)
      .set({ party_status: 'CONFIRMED' })
      .returning('id')
      .executeTakeFirst();
    if (!confirmed) return;
    const bound = await trx
      .updateTable('accounts')
      .set({ party_id: partyId })
      .where('id', '=', row.account_id)
      .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', partyId)]))
      .returning('id')
      .executeTakeFirst();
    if (!bound) throw new HttpError(409, 'This account already has a different party');
  });
}

/**
 * Saves a command ID and starting offset if this approval still needs one. Returns the row when this request
 * gets the claim, or undefined otherwise. A missing offset leaves an unclaimed approval marked unresolved.
 */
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

/** Scopes each write to this command ID while its application still has no recorded grants. */
export function issuanceClaim(db: Db, id: string, commandId: string, beginOffset: number) {
  const thisClaim = db
    .updateTable('onboardings')
    .where('id', '=', id)
    .where('issuance_command_id', '=', commandId)
    .where('ledger_steps', 'is', null);
  return {
    /** Records how far recovery checked the ledger so the next attempt can start there. */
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
    /** Releases the review and its command ID after the operator loses authority over an approved pool. */
    clearReview: () => thisClaim.set({ ...NO_REVIEW, ...NO_ISSUANCE_CLAIM }).execute(),
    /** Keeps the command ID for recovery when the ledger outcome is uncertain. */
    markUnresolved: () => thisClaim.set({ issuance_unresolved: true }).execute(),
    /** Records the confirmed grants and clears the unresolved flag. */
    saveSteps: (steps: LedgerStep[]) =>
      thisClaim.set({ ledger_steps: JSON.stringify(steps), issuance_unresolved: false }).execute(),
  };
}
