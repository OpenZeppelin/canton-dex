import { randomUUID } from 'node:crypto';
import {
  getPoolProposalError,
  type PoolAcceptance,
  type PoolProposal,
  type PoolProposalDecision,
  type PoolProposalTerms,
  type PoolRejection,
  type SeedRecovery,
} from '@canton-dex/shared';
import { createCachedLoader, toFirstSubmissionRejection, toLedgerRejection } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import type { Command, Ledger, Transaction } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { loadAccountParty } from '../iam/store.js';
import type { Db, PoolProposalCommand } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import { isSameProposal, minDeadlineMs } from './helpers.js';
import type { OperatorPools, OperatorPoolsResult, TraderPools } from './pools.js';
import {
  findOperatorProposalRow,
  findProposalRow,
  listOperatorProposals,
  listDvvProposalRows,
  saveAcceptance,
  savePoolCreation,
  savePoolPause,
  saveProposalProgress,
  releaseExpiredPair,
  reserveProposal,
} from './store.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  listTraderPools: TraderPools;
}

export type VenueServices = PoolQueries & { readonly db: Db };

/** Loads the venue's ledger modules on first use, so building the app does not connect to Canton. */
const loadVenueLedger = createCachedLoader(async () => {
  const [pools, proposals, seed, authority, reconciliation, canton] = await Promise.all([
    import('./pools.js'),
    import('./proposal-ledger.js'),
    import('./seed.js'),
    import('./pool-authority.js'),
    import('./proposal-reconciliation.js'),
    import('../canton/ledger.js'),
  ]);
  return { pools, proposals, seed, authority, reconciliation, canton };
});

/**
 * The operator, its venue DVV and the proposal ledger. Terms must name both parties. To `submit`, the operator service
 * must not be able to act as the DVV as well.
 */
async function requireProposalOperator(db: Db, caller: Caller, use: 'read' | 'submit', terms?: PoolProposalTerms) {
  const { pools, proposals } = await loadVenueLedger();
  const operator = await pools.requireOperatorParty(db, caller);
  const dvv = use === 'submit' ? await pools.loadSubmittingVenueDvv(operator) : await pools.loadVenueDvv(operator);
  if (!dvv || (terms && (terms.operator !== operator || terms.dvv !== dvv))) throw new AccessDenied();
  return { operator, dvv, ledger: proposals };
}

export async function loadPoolProposalOptions(db: Db, caller: Caller) {
  const { operator, dvv, ledger } = await requireProposalOperator(db, caller, 'read');
  return (await ledger.loadProposalVenue(operator, dvv)).options;
}

/** Lists the operator's proposals with the state of their seeds. A handover keeps them listed for recovery. */
export async function listPoolProposals(db: Db, caller: Caller): Promise<PoolProposal[]> {
  const { pools, seed } = await loadVenueLedger();
  const proposals = await listOperatorProposals(db, caller.account.id, await pools.requireOperatorParty(db, caller));
  const funded = proposals.filter((proposal) => proposal.seed);
  const availability = await seed.listSeedAvailability(funded.map(({ settlementDeadline }) => settlementDeadline));
  const recoveries = new Map(funded.map(({ requestId }, index) => [requestId, availability[index]]));
  return proposals.map(({ seed: legs, ...proposal }) => {
    const recovery = recoveries.get(proposal.requestId);
    return { ...proposal, seed: legs && recovery ? { ...legs, ...recovery } : null };
  });
}

export async function reviewPoolProposal(db: Db, caller: Caller, requestId: string, terms: PoolProposalTerms) {
  const context = await requireProposalOperator(db, caller, 'read', terms);
  return verifyProposalTerms(context, requestId, terms);
}

const isReviewClosed = (deadlineMs: number) => deadlineMs - Date.now() <= minDeadlineMs;

async function verifyProposalTerms(
  { operator, dvv, ledger }: Awaited<ReturnType<typeof requireProposalOperator>>,
  requestId: string,
  terms: PoolProposalTerms,
) {
  const venue = await ledger.loadProposalVenue(operator, dvv);
  const { factoryCid, registryCid, settlementDeadline } = venue.options;
  if (terms.factoryCid !== factoryCid || terms.registryCid !== registryCid)
    throw new HttpError(409, 'The venue factories changed. Review the pair again.');
  const error = getPoolProposalError(terms, venue.options);
  if (error) throw new HttpError(400, error);
  const id = requestId.toLowerCase();
  ledger.verifyPoolAvailable(venue, id, terms);
  const deadline = Date.parse(terms.settlementDeadline);
  if (
    !Number.isFinite(deadline) ||
    new Date(deadline).toISOString() !== terms.settlementDeadline ||
    deadline > Date.parse(settlementDeadline) ||
    isReviewClosed(deadline)
  )
    throw new HttpError(409, 'The deadline is outside the review window. Review the pair again.');
  return { requestId: id };
}

const createPendingError = (cause?: unknown) =>
  new HttpError(503, 'The pool proposal is awaiting ledger verification', undefined, { cause });
const createRejection = (cause?: unknown) =>
  new HttpError(409, 'The pool proposal request was rejected', undefined, { cause });

async function loadProposalCommand(ledger: Ledger, commandId: string = randomUUID()) {
  return { commandId, beginOffset: await ledger.loadLedgerEnd() };
}

async function loadProposalTransaction(
  ledger: Ledger,
  actor: string,
  { commandId, beginOffset }: PoolProposalCommand,
  submitted: Transaction,
) {
  if (submitted.commandId !== commandId) throw createPendingError();
  const history = await scanHistory(
    ledger,
    beginOffset,
    () => ({ scope: 'parties', parties: [actor] }),
    [],
    (tx) => (tx.commandId === commandId && tx.updateId === submitted.updateId ? tx : undefined),
  ).catch((cause: unknown) => {
    throw createPendingError(cause);
  });
  if (history.outcome !== 'found') throw createPendingError();
  return history.result;
}

/**
 * Funds the seed, then publishes the proposal. Only the call that reserves the request ID submits: a retry answers with
 * the recorded outcome, or 503 until Canton confirms the proposal. A seed that is never published becomes recoverable
 * after its deadline.
 */
export async function authorizePoolProposal(db: Db, caller: Caller, requestId: string, terms: PoolProposalTerms) {
  const id = requestId.toLowerCase();
  const { pools, seed } = await loadVenueLedger();
  const { operatorLedger } = pools;
  async function ensureProposalReservation() {
    const context = await requireProposalOperator(db, caller, 'submit', terms);
    const userId = operatorLedger.identity.userId;
    await releaseExpiredPair(db, terms);
    let previous = await findProposalRow(db, id);
    if (!previous) {
      try {
        await verifyProposalTerms(context, id, terms);
        const funding = await seed.prepareSeed(id, terms);
        const command = await loadProposalCommand(operatorLedger);
        await reserveProposal(db, id, caller.account.id, terms, userId, command);
        return { outcome: 'reserved', funding, seedCommand: command } as const;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
        previous = await findProposalRow(db, id);
        if (!previous) throw error;
      }
    }
    if (previous.operator_account_id !== caller.account.id) throw new AccessDenied();
    if (previous.ledger_user_id !== userId || !isSameProposal(previous.terms, terms))
      throw new HttpError(409, 'The request ID belongs to another proposal');
    if (previous.command_rejected || !previous.publish_by) throw createRejection();
    if (!previous.proposal_cid) throw createPendingError();
    return { outcome: 'published' } as const;
  }
  const reservation = await ensureProposalReservation();
  if (reservation.outcome === 'published') return { requestId: id };

  /** The reservation makes this call the only one that submits under the request ID, so Canton's refusal is final. */
  async function submitCommands(command: PoolProposalCommand, commands: readonly Command[]) {
    if (isReviewClosed(Date.parse(terms.settlementDeadline))) {
      await saveProposalProgress(db, id, { command_rejected: true });
      throw new HttpError(409, 'The review window closed before submission');
    }
    const { commandId, beginOffset } = command;
    const submitted = await operatorLedger
      .submit([terms.operator], [terms.dvv], commands, { commandId, deduplicationOffset: beginOffset })
      .catch(async (cause: unknown) => {
        if (!toFirstSubmissionRejection(cause)) throw createPendingError(cause);
        await saveProposalProgress(db, id, { command_rejected: true, publish_by: null });
        throw createRejection(cause);
      });
    return loadProposalTransaction(operatorLedger, terms.operator, command, submitted);
  }

  const funded = await submitCommands(reservation.seedCommand, reservation.funding);
  const { baseAllocation, quoteAllocation, outcome } = seed.getSeedAllocations(funded, terms);
  await saveProposalProgress(db, id, {
    base_allocation_cid: baseAllocation,
    quote_allocation_cid: quoteAllocation,
    command_rejected: outcome === 'rejected',
  });
  if (outcome === 'rejected') throw new HttpError(409, 'The token registry rejected the seed');
  if (outcome !== 'funded') throw createPendingError();

  const allocations = { baseAllocation, quoteAllocation };
  await seed.verifySeedAllocations(id, terms, allocations);
  // Funding checked the terms. Publication checks the pair and the deadline again; the factory refuses a stale venue.
  const context = await requireProposalOperator(db, caller, 'submit', terms);
  // A pool or proposal created outside the DEX since funding can take the pair. The seed is then recoverable.
  const venue = await context.ledger.loadProposalVenue(context.operator, context.dvv);
  try {
    context.ledger.verifyPoolAvailable(venue, id, terms);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      await saveProposalProgress(db, id, { command_rejected: true });
    throw error;
  }
  const proposal = await seed.prepareProposal(id, terms, allocations);
  const proposalCommand = await loadProposalCommand(operatorLedger);
  await saveProposalProgress(db, id, { proposal_command: JSON.stringify(proposalCommand) });
  const proposed = await submitCommands(proposalCommand, [proposal]);
  const cid = await seed.findProposalCid(proposed, terms);
  if (!cid) throw createPendingError();
  await saveProposalProgress(db, id, { proposal_cid: cid, status: 'PENDING' });
  return { requestId: id };
}

export function recoverPoolSeed(db: Db, caller: Caller, requestId: string, { side }: SeedRecovery) {
  return submitClosingStep(db, caller, requestId.toLowerCase(), { kind: 'seed-recovery', side });
}

export function withdrawPoolProposal(db: Db, caller: Caller, requestId: string) {
  return submitClosingStep(db, caller, requestId.toLowerCase(), { kind: 'proposal-withdrawal' });
}

/** What the operator closes after the deadline: one token of the seed, or the expired proposal. */
type ClosingStep = { kind: 'seed-recovery'; side: SeedRecovery['side'] } | { kind: 'proposal-withdrawal' };

/** The original provider can still close a proposal after a handover. No current delegation or factory is required. */
async function submitClosingStep(db: Db, caller: Caller, requestId: string, step: ClosingStep) {
  const { pools, reconciliation, canton, seed } = await loadVenueLedger();
  const { operatorLedger } = pools;
  const operator = await pools.requireOperatorParty(db, caller);
  const row = await findOperatorProposalRow(db, caller.account.id, operator, requestId);
  if (!row || row.ledger_user_id !== operatorLedger.identity.userId) throw new NotFound();
  const done = step.kind === 'seed-recovery' ? row[`${step.side}_recovery_update_id`] : row.status === 'WITHDRAWN';
  if (done) return { requestId };
  const cid = step.kind === 'seed-recovery' ? row[`${step.side}_allocation_cid`] : row.proposal_cid;
  if (
    !cid ||
    row.status === 'CREATED' ||
    (step.kind === 'proposal-withdrawal' && row.status !== 'EXPIRED') ||
    !(await seed.loadSeedAvailability(row.terms.settlementDeadline)).canRecover
  )
    throw new HttpError(409, 'This withdrawal is not available');

  const rights = await canton.listServiceUserRights(operatorLedger);
  const [actor, other] = rights.filter(({ kind }) => kind && ('CanActAs' in kind || 'CanActAsAnyParty' in kind));
  if (other || !actor?.kind || !('CanActAs' in actor.kind) || actor.kind.CanActAs.value.party !== operator)
    throw new AccessDenied();
  const exercise =
    step.kind === 'seed-recovery'
      ? await seed.prepareSeedRecovery(requestId, row.terms, step.side, cid)
      : await seed.prepareProposalWithdrawal(cid);
  const target = step.kind === 'seed-recovery' ? step.side : 'withdraw';
  const command = await loadProposalCommand(operatorLedger, `pool-recovery-${requestId}-${target}`);
  const submitted = await operatorLedger
    .submit([operator], [], [exercise], { commandId: command.commandId })
    .catch((cause: unknown) => {
      if (!toLedgerRejection(cause)) throw createPendingError(cause);
      throw createRejection(cause);
    });
  const tx = await loadProposalTransaction(operatorLedger, operator, command, submitted);
  if (step.kind === 'seed-recovery') {
    if (!seed.hasSeedRecovery(tx, row.terms, cid)) throw createPendingError();
    await saveProposalProgress(db, requestId, { [`${step.side}_recovery_update_id`]: tx.updateId });
  } else {
    const closure = await reconciliation.findProposalClosure(tx, row, cid);
    if (closure?.status !== 'WITHDRAWN') throw createPendingError();
    await saveProposalProgress(db, requestId, closure);
  }
  return { requestId };
}

async function requireVenueDvv(db: Db, caller: Caller) {
  const { pools } = await loadVenueLedger();
  const operator = await pools.operatorLedger.loadPrimaryParty();
  const dvv = await pools.loadSubmittingVenueDvv(operator);
  if (!dvv || dvv !== (await loadAccountParty(db, caller.account.id))) throw new AccessDenied();
  return { operator, dvv };
}

async function requirePoolAuthority(db: Db, caller: Caller) {
  const { operator, dvv } = await requireVenueDvv(db, caller);
  const { authority, canton } = await loadVenueLedger();
  const ledger = await authority.loadDvvLedger();
  const [right, other] = await canton.listServiceUserRights(ledger);
  const canActAsDvv = right?.kind && 'CanActAs' in right.kind && right.kind.CanActAs.value.party === dvv;
  if (other || !canActAsDvv || (await ledger.loadPrimaryParty()) !== dvv) throw new AccessDenied();
  return { operator, dvv, authority, ledger };
}

export async function listPoolProposalReviews(db: Db, caller: Caller) {
  const { operator, dvv, authority, ledger } = await requirePoolAuthority(db, caller);
  const rows = await listDvvProposalRows(db, dvv);
  return authority.listProposalReviews(ledger, operator, dvv, rows);
}

export function acceptPoolProposal(db: Db, caller: Caller, review: PoolProposalDecision) {
  return decidePoolProposal(db, caller, review, 'accept');
}

export function rejectPoolProposal(db: Db, caller: Caller, review: PoolProposalDecision) {
  return decidePoolProposal(db, caller, review, 'reject');
}

async function decidePoolProposal(
  db: Db,
  caller: Caller,
  { proposalCid, reviewId }: PoolProposalDecision,
  decision: 'accept' | 'reject',
): Promise<PoolAcceptance | PoolRejection> {
  const { operator, dvv, authority, ledger } = await requirePoolAuthority(db, caller);
  const [row] = await listDvvProposalRows(db, dvv, proposalCid);
  if (!row) throw new NotFound();
  const accountId = caller.account.id;
  const previous = row.acceptance_command;
  if (previous) {
    if (
      previous.accountId !== accountId ||
      previous.reviewId !== reviewId ||
      (previous.decision ?? 'accept') !== decision
    )
      throw new HttpError(409, 'Another decision was recorded for this proposal');
    if (previous.rejected) throw createRejection();
    if (decision === 'reject') {
      if (row.status !== 'REJECTED') throw createPendingError();
      return { proposalCid };
    }
    if (!row.creation) throw createPendingError();
    return { proposalCid, poolId: row.creation.poolCid };
  }
  const [review] = await authority.listProposalReviews(ledger, operator, dvv, [row], proposalCid);
  if (review?.reviewId !== reviewId || review.reviewUntilMs <= Date.now())
    throw new HttpError(409, 'The proposal is no longer available for review');
  const command = { accountId, dvv, reviewId, decision, ...(await loadProposalCommand(ledger)) };
  await saveAcceptance(db, proposalCid, command);
  const rejectCommand = async (cause?: unknown): Promise<never> => {
    await saveProposalProgress(db, row.request_id, {
      acceptance_command: JSON.stringify({ ...command, rejected: true }),
    });
    throw createRejection(cause);
  };
  if (review.reviewUntilMs <= Date.now()) return rejectCommand();
  const submitted = await authority.submitProposalDecision(ledger, review, command).catch((cause: unknown) => {
    if (toLedgerRejection(cause)) return rejectCommand(cause);
    throw createPendingError(cause);
  });
  const tx = await loadProposalTransaction(ledger, dvv, command, submitted);
  if (decision === 'reject') {
    const { reconciliation } = await loadVenueLedger();
    const closure = await reconciliation.findProposalClosure(tx, row, proposalCid).catch((cause: unknown) => {
      throw createPendingError(cause);
    });
    if (closure?.status !== 'REJECTED') throw createPendingError();
    await saveProposalProgress(db, row.request_id, closure);
    return { proposalCid };
  }
  const creation = await authority.verifyPoolCreation(tx, review).catch((cause: unknown) => {
    throw createPendingError(cause);
  });
  await savePoolCreation(db, proposalCid, creation);
  return { proposalCid, poolId: creation.poolCid };
}

/** The operator's delegated pools, none without a delegation. */
export const getDelegatedPools = (result: OperatorPoolsResult) => (result.outcome === 'delegated' ? result.pools : []);

/** Lists the trader's venue catalogue or the operator's delegated pools. */
export async function listPools({ db, loadOperatorPools, listTraderPools }: VenueServices, caller: Caller) {
  if (caller.account.role === 'TRADER') return listTraderPools(caller);
  if (caller.account.role === 'DVV') {
    const { dvv } = await requireVenueDvv(db, caller);
    const { pools } = await loadVenueLedger();
    return pools.listDvvPools(db, dvv);
  }
  return getDelegatedPools(await loadOperatorPools(caller));
}

/** Pauses a pool of the operator's delegation. A settlement pass that already runs finishes. */
export async function pausePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  const result = await loadOperatorPools(operator);
  if (result.outcome !== 'delegated' || !result.pools.some((pool) => pool.poolId === poolId)) throw new NotFound();
  return savePoolPause(db, { poolId, paused: true });
}

/** Resumes a pool, also one that left the operator's delegation since its pause. */
export async function resumePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  // Throws `AccessDenied` for an account that is not the venue operator, whatever the delegation covers.
  await loadOperatorPools(operator);
  return savePoolPause(db, { poolId, paused: false });
}
