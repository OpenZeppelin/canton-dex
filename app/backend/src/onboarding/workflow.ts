import { isDeepStrictEqual } from 'node:util';
import type { FastifyBaseLogger } from 'fastify';
import {
  isPartyRegistrationBlock,
  isPreparationExpired,
  getRegistrationPartyHint,
  type Onboarding,
  type OnboardingApplication,
  type PartyChallenge,
  type PartyChallengeRequest,
  type PartySubmission,
  type PartyTopology,
  type ReviewDecision,
  type WalletUser,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound, REQUEST_FAILED_MESSAGE } from '../platform/errors.js';
import type { OperatorPools } from '../venue/pools.js';
import {
  createApprovalRequiredError,
  createOperatorUnavailableError,
  createPartyRequiredError,
  createReviewAuthorityChangedError,
  createStalePreparationError,
} from './errors.js';
import type { Issuance, OnboardingLedger } from './onboarding-ledger.js';
import type { ExternalParties } from './external-parties.js';
import { verifySignedHash } from './party-topology.js';
import * as store from './store.js';
import { getLedgerErrorStatus } from '../canton/helpers.js';

export interface OnboardingServices {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly ledger: OnboardingLedger;
  readonly loadOperatorPools: OperatorPools;
  readonly log: Pick<FastifyBaseLogger, 'warn'>;
}

type IssuanceServices = Pick<OnboardingServices, 'db' | 'ledger' | 'log'>;

export function requireApproval(row: store.OnboardingRow) {
  if (row.review_decision !== 'APPROVED' || !row.reviewed_by) throw createApprovalRequiredError();
  return { reviewedBy: row.reviewed_by, approvedPoolIds: row.approved_pools };
}

/** The account's verified party and how it signs: with the registered Snap key, or through its CIP-0103 wallet. */
export type VerifiedParty = Pick<PartyTopology, 'partyId'> &
  ({ wallet: 'snap'; publicKey: string } | { wallet: 'cip103' });

/** The trader's verified party while the venue's approval stands: a cleared or rejected review closes trading. */
export async function requireVerifiedParty(db: Db, trader: Caller): Promise<VerifiedParty> {
  const row = await store.selectOwnOnboarding(db, trader.account.id).executeTakeFirst();
  if (!row) throw createPartyRequiredError();
  requireApproval(row);
  const partyId = store.getVerifiedPartyId(row);
  const path = store.getPartyPath(row);
  if (partyId && path === 'registered' && row.topology)
    return { wallet: 'snap', partyId, publicKey: row.topology.publicKey };
  if (partyId && path === 'linked') return { wallet: 'cip103', partyId };
  throw createPartyRequiredError();
}

/** The account's party without the approval check, so a trader still sees and recovers their swaps after a review ends. */
export async function requireAccountParty(db: Db, trader: Caller) {
  const partyId = await loadAccountParty(db, trader.account.id);
  if (!partyId) throw createPartyRequiredError();
  return partyId;
}

/** Enables the trader's Ledger API user. A participant failure answers 503, which the trader can retry. */
async function enableWalletUser(
  { parties, log }: Pick<OnboardingServices, 'parties' | 'log'>,
  trader: Caller,
  options?: { preservePrimaryParty: true },
) {
  try {
    await parties.enableUser(trader, options);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    log.warn(
      { accountId: trader.account.id, grpcStatus: getLedgerErrorStatus(error) },
      'Could not provision the wallet user',
    );
    throw new HttpError(503, 'The venue could not enable your wallet user on Canton. Try again.', undefined, {
      cause: error,
    });
  }
}

export async function ensureWalletUser(
  services: Pick<OnboardingServices, 'db' | 'parties' | 'log'>,
  trader: Caller,
): Promise<WalletUser> {
  await store.requirePartyCreationApproval(services.db, trader.account.id);
  await enableWalletUser(services, trader, { preservePrimaryParty: true });
  return { userId: trader.account.subject };
}

async function requireApprovedOnboarding(db: Db, accountId: string, id: string) {
  const own = store.selectOwnOnboarding(db, accountId, id);
  const reload = () => own.executeTakeFirstOrThrow(NotFound);
  const row = await reload();
  return { reload, row, review: requireApproval(row) };
}

async function requireReplaceableProof(db: Db, row: store.OnboardingRow) {
  if (
    row.party_status === 'CONFIRMED' ||
    (row.party_signature && row.party_status !== 'CONFLICT') ||
    (await loadAccountParty(db, row.account_id))
  ) {
    throw new HttpError(409, 'This application already has a signed or linked party');
  }
}

const createReplacedChallengeError = (options?: ErrorOptions) =>
  new HttpError(409, 'This link request is out of date.', 'PARTY_CHALLENGE_REPLACED', options);
const createExpiredChallengeError = () =>
  new HttpError(409, 'The link request expired. Link the party again.', 'PARTY_CHALLENGE_EXPIRED');

async function toPublicChallenge(
  { partyId, operator, nonce, expiresAt, preparationId }: NonNullable<ReturnType<typeof store.parseChallenge>>,
  ledger: OnboardingLedger,
): Promise<PartyChallenge> {
  const synchronizerId = await ledger.loadSynchronizerId();
  return {
    partyId,
    operator,
    synchronizerId,
    templateId: ledger.pingTemplateId,
    challenge: nonce,
    expiresAt,
    preparationId,
  };
}

async function admitOrReopenReview(
  { db, ledger }: Pick<OnboardingServices, 'db' | 'ledger'>,
  row: store.OnboardingRow,
  party: Parameters<OnboardingLedger['admitParty']>[0],
  poolIds: readonly string[],
) {
  try {
    return await ledger.admitParty(party, poolIds);
  } catch (error) {
    if (error instanceof HttpError && error.code === 'REVIEW_AUTHORITY_CHANGED') {
      if (!(await store.reopenUnprovenReview(db, row))) throw createReplacedChallengeError({ cause: error });
    }
    throw error;
  }
}

export async function challengeParty(
  services: OnboardingServices,
  trader: Caller,
  id: string,
  { partyId }: PartyChallengeRequest,
): Promise<PartyChallenge> {
  const { db, ledger } = services;
  const { reload, row, review } = await requireApprovedOnboarding(db, trader.account.id, id);
  const prior = store.parseChallenge(row);
  if (row.party_status === 'CONFIRMED') throw createReplacedChallengeError();
  if (prior?.partyId === partyId && !isPreparationExpired(prior.expiresAt)) {
    try {
      await admitOrReopenReview(services, row, prior, review.approvedPoolIds);
      return await toPublicChallenge(prior, ledger);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'PARTY_CHALLENGE_REPLACED') throw error;
    }
  }
  await requireReplaceableProof(db, row);
  const context = await ledger.loadPingContext();
  const reviewer = await loadAccountParty(db, review.reviewedBy);
  if (reviewer !== context.operator) {
    if (!reviewer) throw createOperatorUnavailableError();
    const transferred = await ledger
      .isReviewTransferred(reviewer, context.operator, review.approvedPoolIds)
      .catch((cause: unknown) => {
        throw createOperatorUnavailableError({ cause });
      });
    if (!transferred) throw createOperatorUnavailableError();
    if (!(await store.reopenUnprovenReview(db, row))) throw createReplacedChallengeError();
    throw createReviewAuthorityChangedError();
  }
  const proof = { ...context, partyId };
  await admitOrReopenReview(services, row, proof, review.approvedPoolIds);
  const saved = (await store.savePartyProof(db, row, { path: 'linked', proof })) ?? (await reload());
  const winner = store.parseChallenge(saved);
  if (saved.party_status !== 'PREPARED' || winner?.partyId !== partyId || isPreparationExpired(winner.expiresAt))
    throw createReplacedChallengeError();
  return toPublicChallenge(winner, ledger);
}

export async function confirmPartyChallenge(
  services: OnboardingServices,
  trader: Caller,
  id: string,
  preparationId: string,
): Promise<Onboarding> {
  const { db, ledger } = services;
  const { row, reload, review } = await requireApprovedOnboarding(db, trader.account.id, id);
  const proof = store.parseChallenge(row);
  if (proof?.preparationId !== preparationId) throw createReplacedChallengeError();
  let verified = row;
  if (row.party_status !== 'CONFIRMED') {
    const observed = await ledger.hasPing(proof).catch((error: unknown) => {
      if (
        error instanceof HttpError &&
        error.code === 'PARTY_PROOF_HISTORY_UNAVAILABLE' &&
        isPreparationExpired(proof.expiresAt)
      )
        return false;
      throw error;
    });
    if (!observed) {
      if (isPreparationExpired(proof.expiresAt)) throw createExpiredChallengeError();
      throw new HttpError(409, 'Waiting for Canton to confirm the transaction.', 'PARTY_PROOF_PENDING');
    }
    const hosting = await admitOrReopenReview(services, row, proof, review.approvedPoolIds);
    verified = (await store.markPartyVerified(db, row, hosting === 'remote')) ?? (await reload());
    if (verified.party_status !== 'CONFIRMED' || verified.preparation_id !== preparationId)
      throw createReplacedChallengeError();
  }
  await issueAccess(services, verified, !verified.issuance_command_id && !verified.issuance_unresolved);
  return store.toOnboarding(await reload());
}

export async function discardPartyChallenge(
  { db, ledger }: OnboardingServices,
  trader: Caller,
  id: string,
  preparationId: string,
): Promise<Onboarding> {
  const accountId = trader.account.id;
  const row =
    (await store.discardPartyChallenge(db, accountId, id, preparationId)) ??
    (await store.selectOwnOnboarding(db, accountId, id).executeTakeFirstOrThrow(NotFound));
  const proof = row.party_status === 'PREPARED' && store.parseChallenge(row);
  return store.toOnboarding(row, proof ? await toPublicChallenge(proof, ledger) : null);
}

export async function retryIssuance(
  services: IssuanceServices,
  trader: Pick<Caller, 'account'>,
  id: string,
): Promise<Onboarding> {
  const { reload, row } = await requireApprovedOnboarding(services.db, trader.account.id, id);
  if (row.party_status !== 'CONFIRMED')
    throw new HttpError(409, 'Verify control of the party before issuing pool access');
  await issueAccess(services, row, true);
  return store.toOnboarding(await reload());
}

/** An operator needs an active delegation to list or review applications, even if it currently covers no pools. */
async function requireDelegatedPools(services: OnboardingServices, caller: Caller) {
  const result = await services.loadOperatorPools(caller);
  if (result.outcome === 'not-delegated') throw new AccessDenied();
  return result.pools;
}

/** Logs only the error code from a participant failure because the error itself can carry request details. */
function warnUnresolved(log: OnboardingServices['log'], onboardingId: string, operation: string, error: unknown): void {
  log.warn(
    { onboardingId, operation, code: error instanceof HttpError ? error.code : undefined },
    'Onboarding needs reconciliation',
  );
}

/** Saves one application for a trader without a verified party. A second application conflicts. */
export async function submitApplication(
  { db }: OnboardingServices,
  { account: trader }: Caller,
  application: OnboardingApplication,
): Promise<Onboarding> {
  if (new Set(application.documents.map((document) => document.id)).size !== application.documents.length) {
    throw new HttpError(400, 'Document IDs must be distinct', 'INVALID_REQUEST');
  }
  if ((await loadAccountParty(db, trader.id)) !== null) throw new HttpError(409, 'This account already has a party');
  const row = await store.insertOnboarding(db, trader.id, application);
  if (!row) throw new HttpError(409, 'An onboarding already exists for this account');
  return store.toOnboarding(row);
}

/** Lists all onboardings, oldest first, for an operator with an active delegation. */
export async function listOnboardings(services: OnboardingServices, operator: Caller): Promise<Onboarding[]> {
  await requireDelegatedPools(services, operator);
  return (await store.listOnboardingRows(services.db)).map((row) => store.toOnboarding(row));
}

/**
 * Records one operator decision after checking the selected pools against the operator's delegation.
 * If the trader's party is already registered, approval starts issuing pool access. Repeating the same
 * review returns the current onboarding. A different review conflicts.
 */
export async function reviewOnboarding(
  services: OnboardingServices,
  caller: Caller,
  id: string,
  decision: ReviewDecision,
): Promise<Onboarding> {
  const { db } = services;
  const delegatedPools = await requireDelegatedPools(services, caller);
  const operator = caller.account;
  const approvedPoolIds = [...new Set(decision.approvedPoolIds)].toSorted();
  const onboarding = store.selectOnboardingById(db, id);
  const reload = () => onboarding.executeTakeFirstOrThrow(NotFound);
  const row = await reload();
  if (row.account_id === operator.id) throw new AccessDenied();
  if (!row.review_decision) {
    if (
      store.getPartyPath(row) === 'registered' &&
      row.party_status === 'CONFIRMED' &&
      decision.partyHint &&
      decision.partyHint !== store.getSuggestedPartyHint(row)
    ) {
      throw new HttpError(409, 'This application already has a registered party with a different name');
    }
    if (!approvedPoolIds.every((poolId) => delegatedPools.some((pool) => pool.poolId === poolId))) {
      throw new HttpError(400, 'Unknown or incompatible pool', 'UNKNOWN_ONBOARDING_POOL');
    }
    const reviewed = await store.saveReview(db, id, operator.id, { ...decision, approvedPoolIds });
    if (reviewed) {
      await issueAccess(services, reviewed, true);
      return store.toOnboarding(await reload());
    }
  }
  // Another review was saved first, possibly by a concurrent request.
  const saved = store.toOnboarding(await reload());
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
  trader: Caller,
  id: string,
  publicKey: string,
): Promise<Onboarding> {
  const { db, parties, log } = services;
  const { reload, row } = await requireApprovedOnboarding(db, trader.account.id, id);
  const onboarding = store.toOnboarding(row);
  const { party } = onboarding;
  const expired = party?.status === 'PREPARED' && isPreparationExpired(party.expiresAt);
  if (party && party.status !== 'REJECTED' && !expired) {
    if (party.publicKey !== publicKey) throw new HttpError(409, 'A different wallet key is already prepared');
    return onboarding;
  }
  await requireReplaceableProof(db, row);
  await enableWalletUser(services, trader);
  let topology: PartyTopology;
  try {
    topology = await parties.prepare(trader, getRegistrationPartyHint(onboarding), publicKey);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    log.warn({ onboardingId: id, grpcStatus: getLedgerErrorStatus(error) }, 'Could not prepare party topology');
    throw new HttpError(500, REQUEST_FAILED_MESSAGE, undefined, { cause: error });
  }
  const prepared = await store.savePartyProof(db, row, { path: 'registered', proof: topology });
  if (prepared) return store.toOnboarding(prepared);
  const latest = await reload();
  requireApproval(latest);
  const concurrent = store.toOnboarding(latest);
  if (concurrent.party?.publicKey !== publicKey) throw new HttpError(409, 'Another request changed this preparation');
  return concurrent;
}

function requireApprovedPreparation(row: store.OnboardingRow, submission: PartySubmission) {
  requireApproval(row);
  const party = store.getTopologyPreparation(row);
  if (party?.preparationId !== submission.preparationId) throw createStalePreparationError();
  if (party.status === 'CONFLICT' || party.status === 'REJECTED')
    throw new HttpError(409, 'This party preparation was rejected');
  if (party.status === 'PREPARED' && isPreparationExpired(party.expiresAt)) {
    throw new HttpError(409, 'The party preparation expired. Prepare it again before signing.');
  }
  if (submission.signature) verifySignedHash(party.publicKey, party.multiHash, submission.signature);
  return party;
}

/** Saves the wallet's signature and resumes registration and pool issuance. A retry may reuse the saved signature. */
export async function submitParty(
  services: OnboardingServices,
  trader: Caller,
  id: string,
  submission: PartySubmission,
): Promise<Onboarding> {
  const { db } = services;
  const allocationAttempt = await store.reserveRegistration(
    db,
    trader.account.id,
    id,
    submission,
    requireApprovedPreparation,
  );
  const reload = () => store.requireCurrentPreparation(db, trader.account.id, id, submission.preparationId);
  return reconcileOnboarding(services, trader, await reload(), { allocationAttempt, reload });
}

/**
 * Returns the trader's onboarding and reconciles pending work with ledger evidence.
 * With no ID, returns null before the trader applies. With an ID, a missing or foreign record raises NotFound.
 */
export async function loadOwnOnboarding(
  services: OnboardingServices,
  trader: Caller,
  id?: string,
): Promise<Onboarding | null> {
  const row = await store.selectOwnOnboarding(services.db, trader.account.id, id).executeTakeFirst();
  if (!row && id !== undefined) throw new NotFound();
  if (row?.party_status === 'PREPARED') {
    const proof = store.parseChallenge(row);
    if (proof) return store.toOnboarding(row, await toPublicChallenge(proof, services.ledger));
  }
  return row ? reconcileOnboarding(services, trader, row) : null;
}

/**
 * Reconciles party registration before pool issuance. Reads check the ledger for committed results.
 * A submission follows its original preparation through every reload. Its allocation attempt must
 * still be current before it can register the party.
 */
async function reconcileOnboarding(
  services: OnboardingServices,
  trader: Caller,
  row: store.OnboardingRow,
  dispatch?: { allocationAttempt: number | undefined; reload: () => Promise<store.OnboardingRow> },
): Promise<Onboarding> {
  const isRegistering = row.party_status === 'SUBMITTING' || row.party_status === 'UNRESOLVED';
  const isIssuing = row.party_status === 'CONFIRMED' && !row.ledger_steps;
  if (row.review_decision !== 'APPROVED' || !(isRegistering || isIssuing)) return store.toOnboarding(row);

  const reload =
    dispatch?.reload ??
    (() => store.selectOwnOnboarding(services.db, trader.account.id, row.id).executeTakeFirstOrThrow(NotFound));
  if (isRegistering) {
    const mayAllocate = dispatch?.allocationAttempt === row.registration_attempts;
    await registerParty(services, trader, row, mayAllocate ? dispatch.allocationAttempt : undefined);
    row = await reload();
  }
  await issueAccess(services, row, dispatch !== undefined);
  return store.toOnboarding(await reload());
}

/**
 * Confirms the signed party on the ledger and saves it as the account's verified party. With an
 * `allocationAttempt` it also sends the saved signature to Canton when the party is not registered yet.
 */
async function registerParty(
  { db, parties, log }: OnboardingServices,
  trader: Caller,
  row: store.OnboardingRow,
  allocationAttempt?: number,
): Promise<void> {
  const party = store.getTopologyPreparation(row);
  const signature = row.party_signature;
  if (!party || !signature) throw new Error('Missing signed party topology');

  let isAllocating = false;
  let isRegistered: boolean;
  try {
    isRegistered = await parties.isRegistered(trader, party);
    if (!isRegistered && allocationAttempt !== undefined) {
      isAllocating = true;
      await parties.allocate(trader, party, signature);
      isAllocating = false;
      isRegistered = await parties.isRegistered(trader, party);
    }
  } catch (error) {
    warnUnresolved(log, row.id, 'Confirming party registration', error);
    const code = error instanceof HttpError ? error.code : undefined;
    // Only a refusal of the very first allocation proves that Canton never saw this signature.
    const block = isPartyRegistrationBlock(code) ? code : undefined;
    if (isAllocating && allocationAttempt === 1 && (block || code === 'PARTY_ALLOCATION_REJECTED')) {
      await store.saveRegistrationFailure(db, row, 'REJECTED', block);
    } else {
      await store.saveRegistrationFailure(db, row, code === 'PARTY_TOPOLOGY_CHANGED' ? 'CONFLICT' : 'UNRESOLVED');
    }
    return;
  }

  if (!isRegistered) {
    await store.saveRegistrationFailure(db, row, 'UNRESOLVED');
    return;
  }
  await store.markPartyVerified(db, row);
}

/**
 * Issues grants for an approved onboarding with a verified party. When `maySubmit` is true, a retry
 * reuses the saved command ID. Reads search the ledger for a previously claimed command.
 */
async function issueAccess(services: IssuanceServices, row: store.OnboardingRow, maySubmit: boolean): Promise<void> {
  const { db, ledger, log } = services;
  if (row.party_status !== 'CONFIRMED' || row.review_decision !== 'APPROVED' || row.ledger_steps) return;
  if (!row.issuance_command_id) {
    if (!maySubmit) return;
    let ledgerEnd: number | undefined;
    try {
      ledgerEnd = await ledger.loadLedgerEnd();
    } catch (error) {
      warnUnresolved(log, row.id, 'Capturing the issuance offset', error);
    }
    const claim = await store.claimIssuance(db, row, ledgerEnd);
    if (!claim) return;
    row = claim;
  }

  const { reviewedBy, approvedPoolIds } = requireApproval(row);
  const operator = await loadAccountParty(db, reviewedBy);
  const commandId = row.issuance_command_id;
  const beginOffset = Number(row.issuance_begin_offset);
  const trader = store.getVerifiedPartyId(row);
  if (!operator || !commandId || !trader || row.issuance_begin_offset === null)
    throw new Error('Incomplete ledger issuance claim');
  const claim = store.createIssuanceClaim(db, row.id, commandId, beginOffset);
  const request = { commandId, beginOffset, operator, trader, poolIds: approvedPoolIds };

  let issuance: Issuance | undefined;
  try {
    issuance = maySubmit ? await ledger.issue(request, claim.saveCheckedOffset) : await ledger.recover(request);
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
