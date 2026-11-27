import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import { sql, type Selectable } from 'kysely';
import pg from 'pg';
import type {
  LedgerStep,
  Onboarding,
  OnboardingApplication,
  OnboardingStatus,
  PartySubmission,
  PoolSummary,
  Review,
  ReviewDecision,
} from '@canton-dex/shared';
import type { ExternalParties } from '../canton/external-parties.js';
import type { Issuance, OnboardingLedger } from '../canton/onboarding-ledger.js';
import { verifyWalletSignature } from '../canton/party-topology.js';
import { accountParty, type Account, type Caller } from '../iam/authentication.js';
import type { Db, OnboardingsTable } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';

export interface OnboardingServices {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly ledger: OnboardingLedger;
  readonly log: Pick<FastifyBaseLogger, 'warn'>;
}

type OnboardingRow = Selectable<OnboardingsTable>;

const PREPARATION_LIFETIME_MS = 10 * 60_000;
/** Column values that clear a review, and the issuance claimed under it. */
const NO_REVIEW = { review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]' };
const NO_ISSUANCE_CLAIM = { issuance_command_id: null, issuance_begin_offset: null, issuance_unresolved: false };

/** Formats PostgreSQL UTC `timestamptz` text, such as `2026-09-23 10:11:12.1234+00`, as an ISO instant. */
function isoInstant(timestamptz: string): string {
  const [, date, time, fraction = ''] =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/.exec(timestamptz) ?? [];
  if (!date || !time) throw new Error(`Unexpected PostgreSQL timestamp ${timestamptz}`);
  const digits = fraction.replace(/0+$/, '');
  return `${date}T${time}${digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`}Z`;
}

function isExpired(isoTimestamp: string): boolean {
  return Date.parse(isoTimestamp) <= Date.now();
}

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
function toOnboarding(row: OnboardingRow): Onboarding {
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
    ledgerSteps: row.ledger_steps ?? [],
    suggestedPartyHint:
      (row.party_status === 'CONFIRMED' && row.party_hint) || suggestPartyHint(row.application.legalName),
  };
}

/** Selects the account's onboarding. With an ID, another account's record is simply not found. */
function ownOnboarding(db: Db, account: Account, id?: string) {
  const own = db.selectFrom('onboardings').selectAll().where('account_id', '=', account.id);
  return id === undefined ? own : own.where('id', '=', id);
}

function requireApproval(onboarding: Onboarding): Review {
  if (onboarding.review?.decision !== 'APPROVED')
    throw new HttpError(409, 'The venue must approve this application first');
  return onboarding.review;
}

/** Logs the failure's code only: participant errors can carry request details. */
function warnUnresolved(log: OnboardingServices['log'], onboardingId: string, operation: string, error: unknown): void {
  log.warn(
    { onboardingId, operation, code: error instanceof HttpError ? error.code : undefined },
    'Onboarding needs reconciliation',
  );
}

/** Saves one application for a trader without a party binding. A second application conflicts. */
export async function submitApplication(
  { db }: OnboardingServices,
  trader: Account,
  application: OnboardingApplication,
): Promise<Onboarding> {
  if (new Set(application.documents.map((document) => document.id)).size !== application.documents.length) {
    throw new HttpError(400, 'Document IDs must be distinct', 'INVALID_REQUEST');
  }
  if ((await accountParty(db, trader.id)) !== null) throw new HttpError(409, 'This account already has a party');
  const row = await db
    .insertInto('onboardings')
    .values({ id: randomUUID(), account_id: trader.id, application: JSON.stringify(application) })
    .onConflict((conflict) => conflict.column('account_id').doNothing())
    .returningAll()
    .executeTakeFirst();
  if (!row) throw new HttpError(409, 'An onboarding already exists for this account');
  return toOnboarding(row);
}

/** Lists all applications, oldest first, with IDs breaking timestamp ties. */
export async function listApplications({ db }: OnboardingServices): Promise<Onboarding[]> {
  return (await db.selectFrom('onboardings').selectAll().orderBy('created_at').orderBy('id').execute()).map(
    toOnboarding,
  );
}

/**
 * Records one operator decision, checking that every approved pool is under the operator's delegation.
 * Approving a trader whose party is already registered issues their access at once. An identical
 * repeat returns the saved review; a different one conflicts.
 */
export async function reviewApplication(
  services: OnboardingServices,
  id: string,
  operator: Account,
  decision: ReviewDecision,
  delegatedPools: readonly PoolSummary[],
): Promise<Onboarding> {
  const { db } = services;
  const approvedPoolIds = [...new Set(decision.approvedPoolIds)].sort();
  const application = db.selectFrom('onboardings').selectAll().where('id', '=', id);
  const row = await application.executeTakeFirst();
  if (!row) throw new NotFound();
  if (row.account_id === operator.id) throw new AccessDenied();
  if (!row.review_decision) {
    if (
      row.party_status === 'CONFIRMED' &&
      decision.partyHint &&
      decision.partyHint !== toOnboarding(row).suggestedPartyHint
    ) {
      throw new HttpError(409, 'This application already has a registered party with a different name');
    }
    if (!approvedPoolIds.every((poolId) => delegatedPools.some((pool) => pool.poolId === poolId))) {
      throw new HttpError(400, 'Unknown or incompatible pool', 'UNKNOWN_ONBOARDING_POOL');
    }
    const reviewed = await db
      .updateTable('onboardings')
      .set({
        review_decision: decision.decision,
        reviewed_by: operator.id,
        reviewed_at: sql<string>`now()`,
        approved_pools: JSON.stringify(approvedPoolIds),
        party_hint: decision.partyHint,
      })
      .where('id', '=', id)
      .where('review_decision', 'is', null)
      .returningAll()
      .executeTakeFirst();
    if (reviewed) {
      await issueAccess(services, reviewed, true);
      return toOnboarding(await application.executeTakeFirstOrThrow());
    }
  }
  // Another review was saved first, possibly by a concurrent request.
  const saved = toOnboarding(await application.executeTakeFirstOrThrow());
  if (
    saved.review?.reviewedBy !== operator.id ||
    saved.review.decision !== decision.decision ||
    !isDeepStrictEqual(saved.review.approvedPoolIds, approvedPoolIds) ||
    saved.review.partyHint !== decision.partyHint
  ) {
    throw new HttpError(409, 'This request already has a different review');
  }
  return saved;
}

/** Creates the topology for the approved name and wallet key. An unsigned preparation expires in ten minutes. */
export async function prepareParty(
  services: OnboardingServices,
  id: string,
  trader: Caller,
  publicKey: string,
): Promise<Onboarding> {
  const { db, parties } = services;
  const row = await ownOnboarding(db, trader.account, id).executeTakeFirst();
  if (!row) throw new NotFound();
  const onboarding = toOnboarding(row);
  const review = requireApproval(onboarding);
  const { party } = onboarding;
  if (party && party.status !== 'REJECTED' && (party.status !== 'PREPARED' || !isExpired(party.expiresAt))) {
    if (party.publicKey !== publicKey) throw new HttpError(409, 'A different wallet key is already prepared');
    return onboarding;
  }
  await parties.enableUser(trader);
  const topology = await parties.prepare(trader, review.partyHint ?? onboarding.suggestedPartyHint, publicKey);
  // The update applies only if neither the review nor the preparation changed since this request read them.
  const prepared = await db
    .updateTable('onboardings')
    .set({
      preparation_id: randomUUID(),
      topology: JSON.stringify(topology),
      party_status: 'PREPARED',
      preparation_expires_at: new Date(Date.now() + PREPARATION_LIFETIME_MS).toISOString(),
    })
    .where('id', '=', id)
    .where('party_signature', 'is', null)
    .where('review_decision', '=', 'APPROVED')
    .where('reviewed_at', '=', row.reviewed_at)
    .where('preparation_id', row.preparation_id === null ? 'is' : '=', row.preparation_id)
    .returningAll()
    .executeTakeFirst();
  if (prepared) return toOnboarding(prepared);
  const concurrent = toOnboarding(await ownOnboarding(db, trader.account, id).executeTakeFirstOrThrow());
  requireApproval(concurrent);
  if (concurrent.party?.publicKey !== publicKey) throw new HttpError(409, 'Another request changed this preparation');
  return concurrent;
}

/** Saves the wallet's signature and registers the party. Without a signature it retries the one already saved. */
export async function submitParty(
  services: OnboardingServices,
  id: string,
  trader: Caller,
  submission: PartySubmission,
): Promise<Onboarding> {
  const { db } = services;
  let allocationAttempt: number | undefined;
  try {
    await db.transaction().execute(async (trx) => {
      const row = await ownOnboarding(trx, trader.account, id).forUpdate().executeTakeFirst();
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
      if (submission.signature) verifyWalletSignature(party.publicKey, party.multiHash, submission.signature);
      if (party.status === 'CONFIRMED' || party.status === 'SUBMITTING') return;
      const signature = row.party_signature ?? submission.signature;
      if (!signature) throw new HttpError(400, 'Sign the prepared topology before submitting it', 'INVALID_REQUEST');
      allocationAttempt = (row.registration_attempts ?? 0) + 1;
      await trx
        .updateTable('onboardings')
        .set({ party_signature: signature, registration_attempts: allocationAttempt, party_status: 'SUBMITTING' })
        .where('id', '=', id)
        .execute();
    });
  } catch (error) {
    // The unique index on the signed party ID reports a party that another application reserved first.
    if (error instanceof pg.DatabaseError && error.code === '23505') {
      throw new HttpError(409, 'This party is already reserved for another application');
    }
    throw error;
  }
  const row = await ownOnboarding(db, trader.account, id).executeTakeFirstOrThrow();
  return resume(services, trader, row, { allocationAttempt });
}

/** Returns the trader's application, or null before they apply. With an ID, a missing or foreign record is NotFound. */
export async function readOwnApplication(
  services: OnboardingServices,
  trader: Caller,
  id?: string,
): Promise<Onboarding | null> {
  const row = await ownOnboarding(services.db, trader.account, id).executeTakeFirst();
  if (!row && id !== undefined) throw new NotFound();
  return row ? resume(services, trader, row) : null;
}

/**
 * Moves an approved application towards issued pool access: first the party registration, then the grants.
 * A read only looks for evidence on the ledger. `dispatch` is passed by the request that submitted the
 * preparation, which alone may send commands; its `allocationAttempt` must still be the current one.
 */
async function resume(
  services: OnboardingServices,
  trader: Caller,
  row: OnboardingRow,
  dispatch?: { allocationAttempt: number | undefined },
): Promise<Onboarding> {
  const isRegistering = row.party_status === 'SUBMITTING' || row.party_status === 'UNRESOLVED';
  const isIssuing = row.party_status === 'CONFIRMED' && !row.ledger_steps;
  if (row.review_decision !== 'APPROVED' || !(isRegistering || isIssuing)) return toOnboarding(row);

  const reload = () => ownOnboarding(services.db, trader.account, row.id).executeTakeFirstOrThrow();
  if (isRegistering) {
    const mayAllocate = dispatch?.allocationAttempt === row.registration_attempts;
    await registerParty(services, trader, row, mayAllocate ? dispatch.allocationAttempt : undefined);
    row = await reload();
  }
  await issueAccess(services, row, dispatch !== undefined);
  return toOnboarding(await reload());
}

/**
 * Confirms the signed party on the ledger and binds it to the account. With an `allocationAttempt` it also
 * sends the saved signature to Canton when the party is not registered yet.
 */
async function registerParty(
  { db, parties, log }: OnboardingServices,
  trader: Caller,
  row: OnboardingRow,
  allocationAttempt?: number,
): Promise<void> {
  const { party } = toOnboarding(row);
  const signature = row.party_signature;
  if (!party || !signature) throw new Error('Missing signed party topology');
  const undecided = (executor: Db) =>
    executor
      .updateTable('onboardings')
      .where('id', '=', row.id)
      .where('preparation_id', '=', party.preparationId)
      .where('party_status', 'in', ['SUBMITTING', 'UNRESOLVED']);
  // Scoped to this attempt, so a late error cannot release a claim that a retry has taken over.
  const thisAttempt = undecided(db).where('registration_attempts', '=', row.registration_attempts);

  let isAllocating = false;
  try {
    let isRegistered = await parties.isRegistered(trader, party);
    if (!isRegistered && allocationAttempt !== undefined) {
      isAllocating = true;
      await parties.allocate(trader, party, signature);
      isAllocating = false;
      isRegistered = await parties.isRegistered(trader, party);
    }
    if (!isRegistered) {
      await thisAttempt.set({ party_status: 'UNRESOLVED' }).execute();
      return;
    }
  } catch (error) {
    warnUnresolved(log, row.id, 'Confirming party registration', error);
    const code = error instanceof HttpError ? error.code : undefined;
    // Only a refusal of the very first allocation proves that Canton never saw this signature.
    if (isAllocating && allocationAttempt === 1 && code === 'PARTY_ALLOCATION_REJECTED') {
      await thisAttempt.set({ party_status: 'REJECTED', party_signature: null, registration_attempts: null }).execute();
    } else {
      await thisAttempt.set({ party_status: code === 'PARTY_TOPOLOGY_CHANGED' ? 'CONFLICT' : 'UNRESOLVED' }).execute();
    }
    return;
  }

  await db.transaction().execute(async (trx) => {
    const confirmed = await undecided(trx).set({ party_status: 'CONFIRMED' }).returning('id').executeTakeFirst();
    if (!confirmed) return;
    const bound = await trx
      .updateTable('accounts')
      .set({ party_id: party.partyId })
      .where('id', '=', trader.account.id)
      .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', party.partyId)]))
      .returning('id')
      .executeTakeFirst();
    if (!bound) throw new HttpError(409, 'This account already has a different party');
  });
}

/**
 * Reserves the command ID and the ledger offset from which this issuance is searched for and deduplicated.
 * Returns nothing when the offset is unavailable or another request claimed first.
 */
async function claimIssuance(
  { db, ledger, log }: OnboardingServices,
  row: OnboardingRow,
): Promise<OnboardingRow | undefined> {
  const unclaimed = db
    .updateTable('onboardings')
    .where('id', '=', row.id)
    .where('issuance_command_id', 'is', null)
    .where('review_decision', '=', 'APPROVED')
    .where('reviewed_at', '=', row.reviewed_at);
  let ledgerEnd: number;
  try {
    ledgerEnd = await ledger.ledgerEnd();
  } catch (error) {
    warnUnresolved(log, row.id, 'Capturing the issuance offset', error);
    await unclaimed.set({ issuance_unresolved: true }).execute();
    return undefined;
  }
  return unclaimed
    .set({ issuance_command_id: randomUUID(), issuance_begin_offset: String(ledgerEnd), issuance_unresolved: false })
    .returningAll()
    .executeTakeFirst();
}

/**
 * Issues the pool grants once the party is registered and the application approved. With `maySubmit`
 * it claims a command and submits it; without, it only searches the ledger for a command already claimed.
 */
async function issueAccess(services: OnboardingServices, row: OnboardingRow, maySubmit: boolean): Promise<void> {
  const { db, ledger, log } = services;
  if (row.party_status !== 'CONFIRMED' || row.review_decision !== 'APPROVED' || row.ledger_steps) return;
  const claim = row.issuance_command_id ? row : maySubmit ? await claimIssuance(services, row) : undefined;
  if (!claim) return;

  const onboarding = toOnboarding(claim);
  const review = requireApproval(onboarding);
  const operator = await accountParty(db, review.reviewedBy);
  const commandId = claim.issuance_command_id;
  const beginOffset = Number(claim.issuance_begin_offset);
  if (!operator || !commandId || !onboarding.party || claim.issuance_begin_offset === null)
    throw new Error('Incomplete ledger issuance claim');
  const trader = onboarding.party.partyId;
  const thisClaim = db
    .updateTable('onboardings')
    .where('id', '=', claim.id)
    .where('issuance_command_id', '=', commandId)
    .where('ledger_steps', 'is', null);

  /** History before a checked offset holds no such command, so a later attempt starts its search there. */
  const saveCheckedOffset = async (checkedOffset: number) => {
    if (!Number.isSafeInteger(checkedOffset) || checkedOffset < beginOffset)
      throw new Error('Invalid checked issuance offset');
    const advanced = await thisClaim
      .where('issuance_begin_offset', '<=', String(checkedOffset))
      .set({ issuance_begin_offset: String(checkedOffset) })
      .returning('id')
      .executeTakeFirst();
    if (!advanced) throw new HttpError(409, 'This issuance claim has changed');
  };

  let issuance: Issuance | undefined;
  try {
    issuance = maySubmit
      ? await ledger.issue(commandId, beginOffset, operator, trader, review.approvedPoolIds, saveCheckedOffset)
      : await ledger.recover(commandId, beginOffset, operator, trader, review.approvedPoolIds);
  } catch (error) {
    if (error instanceof HttpError && error.code === 'REVIEW_AUTHORITY_CHANGED') {
      // The delegation changed after the review. The current operator has to review again, under a new command.
      await thisClaim.set({ ...NO_REVIEW, ...NO_ISSUANCE_CLAIM }).execute();
      return;
    }
    warnUnresolved(log, claim.id, 'Confirming pool access', error);
  }
  if (!issuance?.grants.length) {
    await thisClaim.set({ issuance_unresolved: true }).execute();
    return;
  }
  const steps: LedgerStep[] = issuance.grants.map((grant) => ({ ...grant, commandId, updateId: issuance.updateId }));
  await thisClaim.set({ ledger_steps: JSON.stringify(steps), issuance_unresolved: false }).execute();
}
