import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import {
  preparationTimeRemaining,
  registrationPartyHint,
  type Onboarding,
  type OnboardingApplication,
  type PartySubmission,
  type ReviewDecision,
} from '@canton-dex/shared';
import type { Account, Caller } from '../iam/authentication.js';
import { accountParty } from '../iam/store.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import type { OperatorPools } from '../venue/pools.js';
import type { Issuance, OnboardingLedger } from './onboarding-ledger.js';
import type { ExternalParties } from './external-parties.js';
import * as store from './store.js';

export interface OnboardingServices {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly ledger: OnboardingLedger;
  readonly operatorPools: OperatorPools;
  readonly log: Pick<FastifyBaseLogger, 'warn'>;
}

/** An operator needs an active delegation to list or review applications, even if it currently covers no pools. */
async function requireDelegatedPools(services: OnboardingServices, caller: Caller) {
  const pools = await services.operatorPools(caller);
  if (!pools) throw new AccessDenied();
  return pools;
}

/** Logs only the error code from a participant failure because the error itself can carry request details. */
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
  const row = await store.insertApplication(db, trader.id, application);
  if (!row) throw new HttpError(409, 'An onboarding already exists for this account');
  return store.toOnboarding(row);
}

/** Lists all applications, oldest first, for an operator with an active delegation. */
export async function listApplications(services: OnboardingServices, operator: Caller): Promise<Onboarding[]> {
  await requireDelegatedPools(services, operator);
  return (await store.listApplicationRows(services.db)).map(store.toOnboarding);
}

/**
 * Records one operator decision after checking the selected pools against the operator's delegation.
 * If the trader's party is already registered, approval starts issuing pool access. Repeating the same
 * review returns the current application. A different review conflicts.
 */
export async function reviewApplication(
  services: OnboardingServices,
  id: string,
  caller: Caller,
  decision: ReviewDecision,
): Promise<Onboarding> {
  const { db } = services;
  const delegatedPools = await requireDelegatedPools(services, caller);
  const operator = caller.account;
  const approvedPoolIds = [...new Set(decision.approvedPoolIds)].sort();
  const application = store.applicationById(db, id);
  const row = await application.executeTakeFirst();
  if (!row) throw new NotFound();
  if (row.account_id === operator.id) throw new AccessDenied();
  if (!row.review_decision) {
    if (
      row.party_status === 'CONFIRMED' &&
      decision.partyHint &&
      decision.partyHint !== store.toOnboarding(row).suggestedPartyHint
    ) {
      throw new HttpError(409, 'This application already has a registered party with a different name');
    }
    if (!approvedPoolIds.every((poolId) => delegatedPools.some((pool) => pool.poolId === poolId))) {
      throw new HttpError(400, 'Unknown or incompatible pool', 'UNKNOWN_ONBOARDING_POOL');
    }
    const reviewed = await store.saveReview(db, id, operator.id, { ...decision, approvedPoolIds });
    if (reviewed) {
      await issueAccess(services, reviewed, true);
      return store.toOnboarding(await application.executeTakeFirstOrThrow());
    }
  }
  // Another review was saved first, possibly by a concurrent request.
  const saved = store.toOnboarding(await application.executeTakeFirstOrThrow());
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
  const own = store.ownOnboarding(db, trader.account.id, id);
  const row = await own.executeTakeFirst();
  if (!row) throw new NotFound();
  const onboarding = store.toOnboarding(row);
  store.requireApproval(onboarding);
  const { party } = onboarding;
  const expired = party?.status === 'PREPARED' && preparationTimeRemaining(party.expiresAt, Date.now()) <= 0;
  if (party && party.status !== 'REJECTED' && !expired) {
    if (party.publicKey !== publicKey) throw new HttpError(409, 'A different wallet key is already prepared');
    return onboarding;
  }
  await parties.enableUser(trader);
  const topology = await parties.prepare(trader, registrationPartyHint(onboarding), publicKey);
  const prepared = await store.savePreparation(db, row, topology);
  if (prepared) return store.toOnboarding(prepared);
  const concurrent = store.toOnboarding(await own.executeTakeFirstOrThrow());
  store.requireApproval(concurrent);
  if (concurrent.party?.publicKey !== publicKey) throw new HttpError(409, 'Another request changed this preparation');
  return concurrent;
}

/** Saves the wallet's signature and resumes registration and pool issuance. A retry may reuse the saved signature. */
export async function submitParty(
  services: OnboardingServices,
  id: string,
  trader: Caller,
  submission: PartySubmission,
): Promise<Onboarding> {
  const { db } = services;
  const allocationAttempt = await store.reserveRegistration(db, trader.account.id, id, submission);
  const row = await store.ownOnboarding(db, trader.account.id, id).executeTakeFirstOrThrow();
  return resume(services, trader, row, { allocationAttempt });
}

/**
 * Returns the trader's application and reconciles pending work with ledger evidence.
 * With no ID, returns null before the trader applies. With an ID, a missing or foreign record raises NotFound.
 */
export async function readOwnApplication(
  services: OnboardingServices,
  trader: Caller,
  id?: string,
): Promise<Onboarding | null> {
  const row = await store.ownOnboarding(services.db, trader.account.id, id).executeTakeFirst();
  if (!row && id !== undefined) throw new NotFound();
  return row ? resume(services, trader, row) : null;
}

/**
 * Reconciles party registration before pool issuance. Reads check the ledger for committed results.
 * The request that submitted the preparation can also send commands. Its allocation attempt must still
 * be current before it can register the party.
 */
async function resume(
  services: OnboardingServices,
  trader: Caller,
  row: store.OnboardingRow,
  dispatch?: { allocationAttempt: number | undefined },
): Promise<Onboarding> {
  const isRegistering = row.party_status === 'SUBMITTING' || row.party_status === 'UNRESOLVED';
  const isIssuing = row.party_status === 'CONFIRMED' && !row.ledger_steps;
  if (row.review_decision !== 'APPROVED' || !(isRegistering || isIssuing)) return store.toOnboarding(row);

  const reload = () => store.ownOnboarding(services.db, trader.account.id, row.id).executeTakeFirstOrThrow();
  if (isRegistering) {
    const mayAllocate = dispatch?.allocationAttempt === row.registration_attempts;
    await registerParty(services, trader, row, mayAllocate ? dispatch.allocationAttempt : undefined);
    row = await reload();
  }
  await issueAccess(services, row, dispatch !== undefined);
  return store.toOnboarding(await reload());
}

/**
 * Confirms the signed party on the ledger and binds it to the account. With an `allocationAttempt` it also
 * sends the saved signature to Canton when the party is not registered yet.
 */
async function registerParty(
  { db, parties, log }: OnboardingServices,
  trader: Caller,
  row: store.OnboardingRow,
  allocationAttempt?: number,
): Promise<void> {
  const { party } = store.toOnboarding(row);
  const signature = row.party_signature;
  if (!party || !signature) throw new Error('Missing signed party topology');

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
      await store.saveRegistrationFailure(db, row, 'UNRESOLVED');
      return;
    }
  } catch (error) {
    warnUnresolved(log, row.id, 'Confirming party registration', error);
    const code = error instanceof HttpError ? error.code : undefined;
    // Only a refusal of the very first allocation proves that Canton never saw this signature.
    const block =
      code === 'PARTY_ALLOCATION_LIMIT' || code === 'PARTY_ALLOCATION_DENIED' || code === 'PARTY_SESSION_EXPIRED'
        ? code
        : undefined;
    if (isAllocating && allocationAttempt === 1 && (block || code === 'PARTY_ALLOCATION_REJECTED')) {
      await store.saveRegistrationFailure(db, row, 'REJECTED', block);
    } else {
      await store.saveRegistrationFailure(db, row, code === 'PARTY_TOPOLOGY_CHANGED' ? 'CONFLICT' : 'UNRESOLVED');
    }
    return;
  }

  await store.confirmRegistration(db, row, party.partyId);
}

/**
 * Issues grants for an approved application with a confirmed party. When `maySubmit` is true, a retry
 * reuses the saved command ID. Reads search the ledger for a previously claimed command.
 */
async function issueAccess(services: OnboardingServices, row: store.OnboardingRow, maySubmit: boolean): Promise<void> {
  const { db, ledger, log } = services;
  if (row.party_status !== 'CONFIRMED' || row.review_decision !== 'APPROVED' || row.ledger_steps) return;
  if (!row.issuance_command_id) {
    if (!maySubmit) return;
    let ledgerEnd: number | undefined;
    try {
      ledgerEnd = await ledger.ledgerEnd();
    } catch (error) {
      warnUnresolved(log, row.id, 'Capturing the issuance offset', error);
    }
    const claim = await store.claimIssuance(db, row, ledgerEnd);
    if (!claim) return;
    row = claim;
  }

  const onboarding = store.toOnboarding(row);
  const { reviewedBy, approvedPoolIds } = store.requireApproval(onboarding);
  const operator = await accountParty(db, reviewedBy);
  const commandId = row.issuance_command_id;
  const beginOffset = Number(row.issuance_begin_offset);
  if (!operator || !commandId || !onboarding.party || row.issuance_begin_offset === null)
    throw new Error('Incomplete ledger issuance claim');
  const trader = onboarding.party.partyId;
  const claim = store.issuanceClaim(db, row.id, commandId, beginOffset);

  let issuance: Issuance | undefined;
  try {
    issuance = maySubmit
      ? await ledger.issue(commandId, beginOffset, operator, trader, approvedPoolIds, claim.saveCheckedOffset)
      : await ledger.recover(commandId, beginOffset, operator, trader, approvedPoolIds);
  } catch (error) {
    if (error instanceof HttpError && error.code === 'REVIEW_AUTHORITY_CHANGED') {
      // The delegation changed after the review. The current operator has to review again, under a new command.
      await claim.clearReview();
      return;
    }
    warnUnresolved(log, row.id, 'Confirming pool access', error);
  }
  if (!issuance?.grants.length) {
    await claim.markUnresolved();
    return;
  }
  const steps = issuance.grants.map((grant) => ({ ...grant, commandId, updateId: issuance.updateId }));
  await claim.saveSteps(steps);
}
