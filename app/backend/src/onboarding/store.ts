import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import pg from 'pg';
import {
  PartyHint,
  type LedgerStep,
  type Onboarding,
  type OnboardingApplication,
  type OnboardingStatus,
  type PartyPreparation,
  type PartySubmission,
  type PartyTopology,
  type ReviewDecision,
} from '@canton-dex/shared';
import type { Db, OnboardingsTable, StoredPartyChallenge } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { bindAccountParty } from '../iam/store.js';

const PARTY_PROOF_LIFETIME_MS = 10 * 60_000;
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
  return `dex_${name || 'trader'}`.slice(0, PartyHint.maxLength);
}

function proofPartyId(row: OnboardingRow): string | null {
  const challenge = readChallenge(row);
  return row.topology?.partyId ?? challenge?.partyId ?? null;
}

/** Builds the API record. `schema.sql` guarantees that each group of columns read here is set together. */
export function toOnboarding(row: OnboardingRow): Onboarding {
  const partyId = proofPartyId(row);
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
          }
        : null,
    pendingPartyId: row.party_challenge && row.party_status !== 'CONFIRMED' ? partyId : null,
    verifiedPartyId: row.party_status === 'CONFIRMED' ? partyId : null,
    ledgerSteps: row.ledger_steps ?? [],
    suggestedPartyHint:
      (row.topology && row.party_status === 'CONFIRMED' && row.party_hint) ||
      suggestPartyHint(row.application.legalName),
  };
}

/** A malformed stored proof must never reach the ledger verifier. */
export function readChallenge(row: OnboardingRow): StoredPartyChallenge | null {
  const proof = row.party_challenge;
  if (proof === null) return null;
  if (
    ![proof.partyId, proof.operator, proof.synchronizerId, proof.nonce, proof.expiresAt].every(
      (value) => typeof value === 'string' && value.trim().length > 0,
    ) ||
    !Number.isSafeInteger(proof.beginOffset) ||
    proof.beginOffset < 0 ||
    new Date(proof.expiresAt).toISOString() !== proof.expiresAt
  )
    throw new Error('Invalid stored party challenge');
  return proof;
}

/** Selects the account's onboarding. With an ID, another account's record is simply not found. */
export function ownOnboarding(db: Db, accountId: string, id?: string) {
  const own = db.selectFrom('onboardings').selectAll().where('account_id', '=', accountId);
  return id === undefined ? own : own.where('id', '=', id);
}

export async function requirePartyCreationApproval(db: Db, accountId: string): Promise<void> {
  await db
    .selectFrom('onboardings')
    .select('id')
    .where('account_id', '=', accountId)
    .where('review_decision', '=', 'APPROVED')
    .executeTakeFirstOrThrow(() => new HttpError(403, 'The venue must approve this application first'));
}

/** Authorizes the same party and synchronizer for which the account completed onboarding. */
export async function requireTradingParty(db: Db, accountId: string, partyId: string, synchronizerId: string) {
  await db
    .selectFrom('onboardings')
    .innerJoin('accounts', 'accounts.id', 'onboardings.account_id')
    .select('accounts.id')
    .where('accounts.id', '=', accountId)
    .where('accounts.party_id', '=', partyId)
    .where('ledger_steps', 'is not', null)
    .where(sql<string>`coalesce(topology, party_challenge)->>'partyId'`, '=', partyId)
    .where(sql<string>`coalesce(topology, party_challenge)->>'synchronizerId'`, '=', synchronizerId)
    .executeTakeFirstOrThrow(() => new HttpError(403, 'Complete onboarding for this party and synchronizer first'));
}

/** A signed request must follow the same preparation through every reload. */
export function getCurrentPreparation(db: Db, accountId: string, id: string, preparationId: string) {
  return ownOnboarding(db, accountId, id)
    .where('preparation_id', '=', preparationId)
    .executeTakeFirstOrThrow(() => new HttpError(409, 'This preparation is no longer current'));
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

/** Matches the trader's original proof and approval, including a challenge renewed for the same party. */
function updateCurrentProof(db: Db, row: OnboardingRow) {
  return db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('review_decision', '=', 'APPROVED')
    .where('reviewed_at', '=', row.reviewed_at)
    .where('preparation_id', 'is not distinct from', row.preparation_id)
    .where('party_challenge', 'is not distinct from', row.party_challenge)
    .where('party_status', 'is not distinct from', row.party_status)
    .where('party_signature', 'is not distinct from', row.party_signature);
}

const NO_PARTY_PROOF = {
  preparation_id: null,
  topology: null,
  preparation_expires_at: null,
  party_challenge: null,
  party_status: null,
  party_signature: null,
  registration_attempts: null,
};

export function savePartyProof(
  db: Db,
  row: OnboardingRow,
  proof: Omit<StoredPartyChallenge, 'expiresAt'> | PartyTopology,
) {
  const expiresAt = new Date(Date.now() + PARTY_PROOF_LIFETIME_MS).toISOString();
  const fields =
    'nonce' in proof
      ? { party_challenge: JSON.stringify({ ...proof, expiresAt }) }
      : {
          preparation_id: randomUUID(),
          topology: JSON.stringify(proof),
          party_status: 'PREPARED' as const,
          preparation_expires_at: expiresAt,
        };
  return updateCurrentProof(db, row)
    .set({ ...NO_PARTY_PROOF, ...fields })
    .returningAll()
    .executeTakeFirst();
}

export function reopenUnprovenReview(db: Db, row: OnboardingRow) {
  return updateCurrentProof(db, row)
    .set({ ...NO_REVIEW, ...NO_PARTY_PROOF })
    .execute();
}

function throwRegistrationError(error: unknown): never {
  if (
    error instanceof pg.DatabaseError &&
    error.code === '23505' &&
    (error.constraint === 'onboarding_proven_or_signed_party' || error.constraint === 'accounts_party_id_key')
  ) {
    throw new HttpError(409, 'This party is already reserved for another application', 'PARTY_ALREADY_LINKED');
  }
  throw error;
}

/**
 * Locks the trader's application while checking the preparation and saving the signature.
 * Returns the attempt number allowed to allocate the party, or undefined if it is already submitting or confirmed.
 */
export function reserveRegistration(
  db: Db,
  accountId: string,
  id: string,
  submission: PartySubmission,
  approvedPreparation: (onboarding: Onboarding, submission: PartySubmission) => PartyPreparation,
) {
  return db
    .transaction()
    .execute(async (trx) => {
      const row = await ownOnboarding(trx, accountId, id).forUpdate().executeTakeFirst();
      if (!row) throw new NotFound();
      const party = approvedPreparation(toOnboarding(row), submission);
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
    })
    .catch(throwRegistrationError);
}

/** Limits updates to the same preparation while its registration is submitting or unresolved. */
function pendingRegistration(db: Db, row: OnboardingRow) {
  return db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('preparation_id', '=', row.preparation_id)
    .where('registration_attempts', '=', row.registration_attempts)
    .where('party_status', 'in', ['SUBMITTING', 'UNRESOLVED']);
}

/** Records a failure only for the current attempt. A rejection releases its signature so the trader can prepare again. */
export function saveRegistrationFailure(db: Db, row: OnboardingRow, status: 'REJECTED' | 'CONFLICT' | 'UNRESOLVED') {
  return pendingRegistration(db, row)
    .set(
      status === 'REJECTED'
        ? { party_status: status, party_signature: null, registration_attempts: null }
        : { party_status: status },
    )
    .execute();
}

/**
 * Confirms the current signature or Ping proof and binds its party to the account in one transaction.
 * An existing binding to a different party rolls back the confirmation.
 */
export function confirmRegistration(db: Db, row: OnboardingRow) {
  return db
    .transaction()
    .execute(async (trx) => {
      const proof = row.party_challenge ? updateCurrentProof(trx, row) : pendingRegistration(trx, row);
      const confirmed = await proof.set({ party_status: 'CONFIRMED' }).returningAll().executeTakeFirst();
      if (!confirmed) return;
      const partyId = proofPartyId(confirmed);
      if (!partyId) throw new Error('Confirmed registration has no party ID');
      if (!(await bindAccountParty(trx, confirmed.account_id, partyId)))
        throw new HttpError(409, 'This account already has a different party', 'PARTY_ALREADY_LINKED');
      return confirmed;
    })
    .catch(throwRegistrationError);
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
