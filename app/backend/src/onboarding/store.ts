import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import pg from 'pg';
import {
  PartyHint,
  type LedgerStep,
  type Onboarding,
  type OnboardingApplication,
  type OnboardingStatus,
  type PartyRegistrationBlock,
  type PartyChallenge,
  type PartyPreparation,
  type PartySubmission,
  type PartyTopology,
  type ReviewDecision,
} from '@canton-dex/shared';
import type { Db, OnboardingsTable, StoredPartyChallenge } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { saveAccountParty } from '../iam/store.js';
import { APPROVAL_REQUIRED_MESSAGE, createStalePreparationError } from './errors.js';
import { toIsoInstant } from '../platform/helpers.js';

const PARTY_PROOF_LIFETIME_MS = 10 * 60_000;
/** Column values that clear a review, and the issuance claimed under it. */
const NO_REVIEW = { review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]' };
const NO_ISSUANCE_CLAIM = { issuance_command_id: null, issuance_begin_offset: null, issuance_unresolved: false };

export type OnboardingRow = Selectable<OnboardingsTable>;

/** Derives the public status from the review decision, party registration and recorded grants. */
function getOnboardingStatus(row: OnboardingRow): OnboardingStatus {
  const { review_decision: decision, party_status: partyStatus } = row;
  if (decision === null) return partyStatus === 'CONFIRMED' ? 'AWAITING_REVIEW' : 'AWAITING_REVIEW_AND_PARTY';
  if (decision === 'REJECTED') return 'REJECTED';
  if (row.ledger_steps) return 'COMPLETED';
  if (partyStatus === null || partyStatus === 'PREPARED') return 'AWAITING_PARTY';
  if (partyStatus !== 'CONFIRMED') return `PARTY_${partyStatus}`;
  if (row.issuance_unresolved) return 'LEDGER_UNRESOLVED';
  return row.issuance_command_id ? 'LEDGER_SUBMITTING' : 'LEDGER_PENDING';
}

/** How a party gets verified: registered with the Snap, or linked from a CIP-0103 wallet. */
export type PartyPath = 'registered' | 'linked';

/** The path the onboarding's party is on, or null before it has one. `schema.sql` allows one proof per row. */
export function getPartyPath(row: OnboardingRow): PartyPath | null {
  if (row.topology) return 'registered';
  return row.party_challenge ? 'linked' : null;
}

export function getSuggestedPartyHint(row: OnboardingRow): string {
  if (getPartyPath(row) === 'registered' && row.party_status === 'CONFIRMED' && row.party_hint) return row.party_hint;
  const name = row.application.legalName
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `dex_${name || 'trader'}`.slice(0, PartyHint.maxLength);
}

export function getVerifiedPartyId(row: OnboardingRow): string | null {
  if (row.party_status !== 'CONFIRMED') return null;
  return row.topology?.partyId ?? row.party_challenge?.partyId ?? null;
}

export function getTopologyPreparation(row: OnboardingRow): PartyPreparation | null {
  if (!row.topology || !row.preparation_id || !row.preparation_expires_at || !row.party_status) return null;
  return {
    ...row.topology,
    preparationId: row.preparation_id,
    expiresAt: toIsoInstant(row.preparation_expires_at),
    status: row.party_status,
    ...(row.registration_block && { registrationBlock: row.registration_block }),
  };
}

/** Builds the API record. `schema.sql` guarantees that each group of columns read here is set together. */
export function toOnboarding(row: OnboardingRow, pendingPartyChallenge: PartyChallenge | null = null): Onboarding {
  return {
    id: row.id,
    accountId: row.account_id,
    application: row.application,
    status: getOnboardingStatus(row),
    createdAt: toIsoInstant(row.created_at),
    review:
      row.review_decision && row.reviewed_by && row.reviewed_at
        ? {
            decision: row.review_decision,
            approvedPoolIds: row.approved_pools,
            partyHint: row.party_hint,
            reviewedBy: row.reviewed_by,
            reviewedAt: toIsoInstant(row.reviewed_at),
          }
        : null,
    party: getTopologyPreparation(row),
    pendingPartyChallenge,
    verifiedPartyId: getVerifiedPartyId(row),
    ledgerSteps: row.ledger_steps ?? [],
    suggestedPartyHint: getSuggestedPartyHint(row),
  };
}

/** A malformed stored proof must never reach the ledger verifier. */
export function parseChallenge(row: OnboardingRow) {
  const { party_challenge: proof, preparation_id: preparationId, preparation_expires_at: expiresAt } = row;
  if (proof === null) return null;
  if (
    !preparationId ||
    !expiresAt ||
    ![proof.partyId, proof.operator, proof.synchronizerId].every(
      (value) => typeof value === 'string' && value.trim().length > 0,
    ) ||
    !Number.isSafeInteger(proof.beginOffset) ||
    proof.beginOffset < 0
  )
    throw new Error('Invalid stored party challenge');
  const nonce = `Link ${proof.partyId} to Canton DEX account ${row.account_id} for application ${row.id}. Challenge ${preparationId}`;
  return { ...proof, preparationId, nonce, expiresAt: toIsoInstant(expiresAt) };
}

/** Selects the account's onboarding. With an ID, another account's record is simply not found. */
export function selectOwnOnboarding(db: Db, accountId: string, id?: string) {
  const own = db.selectFrom('onboardings').selectAll().where('account_id', '=', accountId);
  return id === undefined ? own : own.where('id', '=', id);
}

export async function requirePartyCreationApproval(db: Db, accountId: string): Promise<void> {
  await db
    .selectFrom('onboardings')
    .select('id')
    .where('account_id', '=', accountId)
    .where('review_decision', '=', 'APPROVED')
    .executeTakeFirstOrThrow(() => new HttpError(403, APPROVAL_REQUIRED_MESSAGE));
}

/** A signed request must follow the same preparation through every reload. */
export function requireCurrentPreparation(db: Db, accountId: string, id: string, preparationId: string) {
  return selectOwnOnboarding(db, accountId, id)
    .where('preparation_id', '=', preparationId)
    .executeTakeFirstOrThrow(createStalePreparationError);
}

/** Selects an onboarding by ID across accounts. The caller must authorize access. */
export function selectOnboardingById(db: Db, id: string) {
  return db.selectFrom('onboardings').selectAll().where('id', '=', id);
}

/** Lists every onboarding in submission order, with IDs breaking timestamp ties. */
export function listOnboardingRows(db: Db) {
  return db.selectFrom('onboardings').selectAll().orderBy('created_at').orderBy('id').execute();
}

/** Returns the new row, or undefined if this account already has an onboarding. */
export function insertOnboarding(db: Db, accountId: string, application: OnboardingApplication) {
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
    .where('party_status', 'is not distinct from', row.party_status);
}

const NO_PARTY_PROOF = {
  registration_block: null,
  preparation_id: null,
  topology: null,
  preparation_expires_at: null,
  party_challenge: null,
  party_status: null,
  party_signature: null,
  registration_attempts: null,
};

type PartyProof = { path: 'linked'; proof: StoredPartyChallenge } | { path: 'registered'; proof: PartyTopology };

export function savePartyProof(db: Db, row: OnboardingRow, { path, proof }: PartyProof) {
  const expiresAt = new Date(Date.now() + PARTY_PROOF_LIFETIME_MS).toISOString();
  return updateCurrentProof(db, row)
    .set({
      ...NO_PARTY_PROOF,
      preparation_id: randomUUID(),
      party_status: 'PREPARED',
      preparation_expires_at: expiresAt,
      [path === 'linked' ? 'party_challenge' : 'topology']: JSON.stringify(proof),
    })
    .returningAll()
    .executeTakeFirst();
}

export function discardPartyChallenge(db: Db, accountId: string, id: string, preparationId: string) {
  return db
    .updateTable('onboardings')
    .set(NO_PARTY_PROOF)
    .where('account_id', '=', accountId)
    .where('id', '=', id)
    .where('preparation_id', '=', preparationId)
    .where('party_status', '=', 'PREPARED')
    .where('party_challenge', 'is not', null)
    .returningAll()
    .executeTakeFirst();
}

export function reopenUnprovenReview(db: Db, row: OnboardingRow) {
  return updateCurrentProof(db, row)
    .set({ ...NO_REVIEW, ...NO_PARTY_PROOF })
    .returning('id')
    .executeTakeFirst();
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
  requireApprovedPreparation: (row: OnboardingRow, submission: PartySubmission) => PartyPreparation,
) {
  return db
    .transaction()
    .execute(async (trx) => {
      const row = await selectOwnOnboarding(trx, accountId, id).forUpdate().executeTakeFirst();
      if (!row) throw new NotFound();
      const party = requireApprovedPreparation(row, submission);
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
function updatePendingRegistration(db: Db, row: OnboardingRow) {
  return db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('preparation_id', '=', row.preparation_id)
    .where('registration_attempts', '=', row.registration_attempts)
    .where('party_status', 'in', ['SUBMITTING', 'UNRESOLVED']);
}

/** Records a failure only for the current attempt. A rejection releases its signature so the trader can prepare again. */
export function saveRegistrationFailure(
  db: Db,
  row: OnboardingRow,
  status: 'REJECTED' | 'CONFLICT' | 'UNRESOLVED',
  block?: PartyRegistrationBlock,
) {
  return updatePendingRegistration(db, row)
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
 * Marks the party verified by the current signature or Ping proof, and saves the Party ID and remote
 * flag in the same transaction. Rolls back if the account already has a different party.
 */
export function markPartyVerified(db: Db, row: OnboardingRow, isRemote = false) {
  return db
    .transaction()
    .execute(async (trx) => {
      const proof = getPartyPath(row) === 'linked' ? updateCurrentProof(trx, row) : updatePendingRegistration(trx, row);
      const verified = await proof.set({ party_status: 'CONFIRMED' }).returningAll().executeTakeFirst();
      if (!verified) return;
      const partyId = getVerifiedPartyId(verified);
      if (!partyId) throw new Error('A verified onboarding has no party ID');
      if (!(await saveAccountParty(trx, verified.account_id, partyId, isRemote)))
        throw new HttpError(409, 'This account already has a different party', 'PARTY_ALREADY_LINKED');
      return verified;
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
export function createIssuanceClaim(db: Db, id: string, commandId: string, beginOffset: number) {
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
    saveSteps: (steps: readonly LedgerStep[]) =>
      thisClaim.set({ ledger_steps: JSON.stringify(steps), issuance_unresolved: false }).execute(),
  };
}
