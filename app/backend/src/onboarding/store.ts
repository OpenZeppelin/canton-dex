import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql, type Selectable } from 'kysely';
import { accountParty, requireRole, type Account } from '../iam/accounts.js';
import type { Db, OnboardingsTable } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import { enumeration, list, text } from '../platform/request.js';
import { present, stored, storedObject, storedText } from '../platform/stored.js';
import { isoInstant } from '../platform/time.js';
import {
  DECISIONS,
  storedApplication,
  suggestHint,
  validateReview,
  type LedgerStep,
  type Onboarding,
  type PartyPreparation,
  type OnboardingApplication,
  type ReviewDecision,
} from './model.js';

/** Null means the operator has no delegation. A delegated venue can have zero pools. */
export type ReviewPools = readonly { readonly poolId: string; readonly name: string }[] | null;

async function requireDelegation(caller: Account, operatorPools: () => Promise<ReviewPools>) {
  requireRole(caller, 'OPERATOR');
  const pools = await operatorPools();
  if (pools === null) throw new AccessDenied();
  return pools;
}

function readParty(row: Selectable<OnboardingsTable>): PartyPreparation | null {
  if (row.topology === null) return null;
  return stored('party topology', row.topology, (value) => {
    const fields = storedObject(value, ['partyId', 'publicKey', 'publicKeyFingerprint', 'multiHash',
      'synchronizerId', 'participantId', 'topologyTransactions']);
    return {
      preparationId: present(row.preparation_id, 'preparation ID'),
      expiresAt: isoInstant(present(row.preparation_expires_at, 'preparation expiry')),
      partyId: storedText(fields.partyId),
      publicKey: storedText(fields.publicKey),
      publicKeyFingerprint: storedText(fields.publicKeyFingerprint),
      multiHash: storedText(fields.multiHash),
      synchronizerId: storedText(fields.synchronizerId),
      participantId: storedText(fields.participantId),
      topologyTransactions: present(list(fields.topologyTransactions, storedText), 'topology transactions'),
      confirmed: row.party_confirmed,
      status: row.party_confirmed ? 'CONFIRMED' : row.registration_failure ?? (row.party_signature ? 'SUBMITTING' : 'PREPARED'),
    };
  });
}

function readStep(value: unknown): LedgerStep {
  const fields = storedObject(value, ['key', 'commandId', 'contractId', 'updateId', 'issuer', 'status']);
  return {
    key: storedText(fields.key), commandId: storedText(fields.commandId), contractId: storedText(fields.contractId),
    updateId: storedText(fields.updateId), issuer: storedText(fields.issuer),
    status: present(enumeration(fields.status, ['CONFIRMED'] as const), 'confirmed step'),
  };
}

function status(row: Selectable<OnboardingsTable>, complete: boolean): Onboarding['status'] {
  if (row.review_decision === null) return row.party_confirmed ? 'AWAITING_REVIEW' : 'AWAITING_REVIEW_AND_PARTY';
  if (row.review_decision === 'REJECTED') return 'REJECTED';
  if (row.ledger_steps !== null) return complete ? 'COMPLETED' : 'LEDGER_UNRESOLVED';
  if (row.issuance_unresolved) return 'LEDGER_UNRESOLVED';
  if (row.issuance_command_id !== null) return 'LEDGER_SUBMITTING';
  if (row.party_confirmed) return 'LEDGER_PENDING';
  if (row.registration_failure) return `PARTY_${row.registration_failure}`;
  return row.party_signature ? 'PARTY_SUBMITTING' : 'AWAITING_PARTY';
}

export function toOnboarding(row: Selectable<OnboardingsTable>): Onboarding {
  const application = stored('application', row.application, storedApplication);
  const party = readParty(row);
  const review =
    row.review_decision === null
      ? null
      : {
          decision: present(enumeration(row.review_decision, DECISIONS), 'review decision'),
          approvedPoolIds: stored('approved pools', row.approved_pools, (value) =>
            list(value, (item) => present(text(item), 'pool id')),
          ),
          reviewedBy: present(row.reviewed_by, 'reviewed_by'),
          reviewedAt: isoInstant(present(row.reviewed_at, 'reviewed_at')),
          partyHint: row.party_hint,
        };
  const steps = row.ledger_steps === null ? [] : stored('ledger steps', row.ledger_steps, (value) => list(value, readStep));
  const expected = review?.approvedPoolIds.map((pool) => `access:${pool}`) ?? [];
  // Earlier applications issued only pool grants. Keep their original evidence.
  if (steps.some((step) => step.key === 'attestation')) expected.push('attestation');
  const complete = !!review && row.party_confirmed && steps.length > 0 &&
    isDeepStrictEqual(steps.map((step) => step.key).sort(), expected.sort()) &&
    new Set(steps.map((step) => step.contractId)).size === steps.length &&
    steps.every((step) => step.commandId === row.issuance_command_id && step.updateId === steps[0]?.updateId);
  return {
    id: row.id,
    accountId: row.account_id,
    application,
    kycResult: row.kyc_result,
    status: status(row, complete),
    partyMode: row.party_mode,
    createdAt: isoInstant(row.created_at),
    review,
    party,
    ledgerSteps: steps,
    suggestedPartyHint: (party?.confirmed && row.party_hint) || suggestHint(application.legalName),
  };
}

/** Persists applications and operator decisions, checking the caller's role and ownership. */
export class OnboardingStore {
  /** Uses the supplied database connection; schema initialization belongs to bootstrap. */
  constructor(private readonly db: Db) {}

  /**
   * Saves one application for a trader without a party binding.
   * An existing application or party binding causes a 409 conflict; neither is overwritten.
   */
  async create(caller: Account, application: OnboardingApplication, kycResult: 'PASS'): Promise<Onboarding> {
    requireRole(caller, 'TRADER');
    if ((await accountParty(this.db, caller.id)) !== null) throw new HttpError(409, 'This account already has a party');
    const row = await this.db
      .insertInto('onboardings')
      .values({
        id: randomUUID(), account_id: caller.id, application: JSON.stringify(application),
        party_mode: 'external', kyc_result: kycResult,
      })
      .onConflict((conflict) => conflict.column('account_id').doNothing())
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new HttpError(409, 'An onboarding already exists for this account');
    return toOnboarding(row);
  }

  /** Returns a trader's own application. Missing records and another trader's records both cause NotFound. */
  async getOwned(id: string, caller: Account): Promise<Onboarding> {
    requireRole(caller, 'TRADER');
    const row = await this.db.selectFrom('onboardings').selectAll()
      .where('id', '=', id).where('account_id', '=', caller.id).executeTakeFirst();
    if (!row) throw new NotFound();
    return toOnboarding(row);
  }

  /** Returns the trader's saved application, or null before their first submission. */
  async mine(caller: Account): Promise<Onboarding | null> {
    requireRole(caller, 'TRADER');
    const row = await this.db.selectFrom('onboardings').selectAll().where('account_id', '=', caller.id).executeTakeFirst();
    return row ? toOnboarding(row) : null;
  }

  /** Lists all applications for a currently delegated operator, oldest first, with IDs breaking timestamp ties. */
  async list(caller: Account, operatorPools: () => Promise<ReviewPools>): Promise<Onboarding[]> {
    await requireDelegation(caller, operatorPools);
    const rows = await this.db.selectFrom('onboardings').selectAll().orderBy('created_at').orderBy('id').execute();
    return rows.map(toOnboarding);
  }

  /** Checks live delegation before recording a decision and pool eligibility for approval. Identical retries return the saved review. */
  async review(
    id: string,
    caller: Account,
    decision: ReviewDecision,
    operatorPools: () => Promise<ReviewPools>,
  ): Promise<Onboarding> {
    const pools = await requireDelegation(caller, operatorPools);
    validateReview(decision);
    const approvedPools = [...new Set(decision.approvedPoolIds)].sort();
    const query = this.db.selectFrom('onboardings').selectAll().where('id', '=', id);
    const row = await query.executeTakeFirst();
    if (!row) throw new NotFound();
    if (row.account_id === caller.id) throw new AccessDenied();
    const current = toOnboarding(row);
    if (!current.review) {
      if (decision.decision === 'APPROVED') {
        if (current.party?.confirmed && decision.partyHint && decision.partyHint !== current.suggestedPartyHint) {
          throw new HttpError(409, 'This application already has a registered party with a different name');
        }
        const eligible = new Set(pools.map((pool) => pool.poolId));
        if (!approvedPools.every((pool) => eligible.has(pool))) {
          throw new HttpError(400, 'Unknown or incompatible pool', 'UNKNOWN_ONBOARDING_POOL');
        }
      }
      const updated = await this.db.updateTable('onboardings').set({
        review_decision: decision.decision, reviewed_by: caller.id, reviewed_at: sql<string>`now()`,
        approved_pools: JSON.stringify(approvedPools), party_hint: decision.partyHint,
      }).where('id', '=', id).where('review_decision', 'is', null).returningAll().executeTakeFirst();
      if (updated) return toOnboarding(updated);
    }
    const saved = current.review ? current : toOnboarding(await query.executeTakeFirstOrThrow());
    const review = saved.review;
    if (review?.reviewedBy !== caller.id || review.decision !== decision.decision ||
        !isDeepStrictEqual(review.approvedPoolIds, approvedPools) || review.partyHint !== decision.partyHint) {
      throw new HttpError(409, 'This request already has a different review');
    }
    return saved;
  }
}
