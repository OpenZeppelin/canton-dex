import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import type { Onboarding, OnboardingApplication, PartySubmission, ReviewDecision } from '@canton-dex/shared';
import type { Account, Caller } from '../iam/authentication.js';
import { accountParty } from '../iam/store.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import type { OperatorPools } from '../venue/pools.js';
import type { Issuance, OnboardingLedger } from './onboarding-ledger.js';
import { isExpired, requireApproval, toOnboarding, type OnboardingRow } from './model.js';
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
  const row = await store.insertApplication(db, trader.id, application);
  if (!row) throw new HttpError(409, 'An onboarding already exists for this account');
  return toOnboarding(row);
}

/** Lists all applications, oldest first, with IDs breaking timestamp ties. */
export async function listApplications(services: OnboardingServices, operator: Caller): Promise<Onboarding[]> {
  await requireDelegatedPools(services, operator);
  return (await store.listApplicationRows(services.db)).map(toOnboarding);
}

/**
 * Records one operator decision, checking that every approved pool is under the operator's delegation.
 * Approving a trader whose party is already registered issues their access at once. An identical
 * repeat returns the saved review; a different one conflicts.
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
      decision.partyHint !== toOnboarding(row).suggestedPartyHint
    ) {
      throw new HttpError(409, 'This application already has a registered party with a different name');
    }
    if (!approvedPoolIds.every((poolId) => delegatedPools.some((pool) => pool.poolId === poolId))) {
      throw new HttpError(400, 'Unknown or incompatible pool', 'UNKNOWN_ONBOARDING_POOL');
    }
    const reviewed = await store.saveReview(db, id, operator.id, { ...decision, approvedPoolIds });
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
  const own = store.ownOnboarding(db, trader.account.id, id);
  const row = await own.executeTakeFirst();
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
  const prepared = await store.savePreparation(db, row, topology);
  if (prepared) return toOnboarding(prepared);
  const concurrent = toOnboarding(await own.executeTakeFirstOrThrow());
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
  const allocationAttempt = await store.reserveRegistration(db, trader.account.id, id, submission);
  const row = await store.ownOnboarding(db, trader.account.id, id).executeTakeFirstOrThrow();
  return resume(services, trader, row, { allocationAttempt });
}

/** Returns the trader's application, or null before they apply. With an ID, a missing or foreign record is NotFound. */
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

  const reload = () => store.ownOnboarding(services.db, trader.account.id, row.id).executeTakeFirstOrThrow();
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
    if (isAllocating && allocationAttempt === 1 && code === 'PARTY_ALLOCATION_REJECTED') {
      await store.saveRegistrationFailure(db, row, 'REJECTED');
    } else {
      await store.saveRegistrationFailure(db, row, code === 'PARTY_TOPOLOGY_CHANGED' ? 'CONFLICT' : 'UNRESOLVED');
    }
    return;
  }

  await store.confirmRegistration(db, row, party.partyId, trader.account.id);
}

/**
 * Issues the pool grants once the party is registered and the application approved. With `maySubmit`
 * it claims a command and submits it; without, it only searches the ledger for a command already claimed.
 */
async function issueAccess(services: OnboardingServices, row: OnboardingRow, maySubmit: boolean): Promise<void> {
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

  const onboarding = toOnboarding(row);
  const { reviewedBy, approvedPoolIds } = requireApproval(onboarding);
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
