import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getPoolProposalError, isSameAmount, type PoolProposalTerms } from '@canton-dex/shared';
import { toLedgerRejection } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import type { Command } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import type { Db, PoolProposalCommand } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import { minDeadlineMs } from './helpers.js';
import type { OperatorPools, OperatorPoolsResult, TraderPools } from './pools.js';
import {
  findSeedReservation,
  listOperatorProposals,
  savePoolPause,
  saveProposalProgress,
  saveSeedAuthorization,
} from './store.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  listTraderPools: TraderPools;
}

export type VenueServices = PoolQueries & { readonly db: Db };

async function requireProposalOperator(db: Db, caller: Caller, terms?: PoolProposalTerms, forSubmission = false) {
  const { requireOperatorParty, loadVenueDvv } = await import('./pools.js');
  const operator = await requireOperatorParty(db, caller);
  const dvv = await loadVenueDvv(operator, forSubmission);
  if (!dvv || (terms && (terms.operator !== operator || terms.dvv !== dvv))) throw new AccessDenied();
  return { operator, dvv, ledger: await import('./proposal-ledger.js') };
}

export async function loadPoolProposalOptions(db: Db, caller: Caller) {
  const { operator, dvv, ledger } = await requireProposalOperator(db, caller);
  return (await ledger.loadProposalVenue(operator, dvv)).options;
}

export async function listPoolProposals(db: Db, caller: Caller) {
  const { operator, dvv, ledger } = await requireProposalOperator(db, caller);
  await ledger.loadDelegatedContracts(operator, dvv);
  return listOperatorProposals(db, caller.account.id, operator, dvv);
}

export async function reviewPoolProposal(db: Db, caller: Caller, requestId: string, terms: PoolProposalTerms) {
  const context = await requireProposalOperator(db, caller, terms);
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

function isSameProposal(left: PoolProposalTerms, right: PoolProposalTerms) {
  const { base, quote, ...settings } = left;
  const { base: otherBase, quote: otherQuote, ...otherSettings } = right;
  const isSameToken = (a: typeof base, b: typeof base) =>
    isSameAmount(a.amount, b.amount) && isDeepStrictEqual({ ...a, amount: b.amount }, b);
  return isSameToken(base, otherBase) && isSameToken(quote, otherQuote) && isDeepStrictEqual(settings, otherSettings);
}

export async function authorizePoolProposal(db: Db, caller: Caller, requestId: string, terms: PoolProposalTerms) {
  const id = requestId.toLowerCase();
  const { operatorLedger } = await import('./pools.js');
  const seed = await import('./seed.js');
  const loadCommand = async () => ({ commandId: randomUUID(), beginOffset: await operatorLedger.loadLedgerEnd() });
  async function reserveSeed() {
    const context = await requireProposalOperator(db, caller, terms, true);
    const userId = operatorLedger.identity.userId;
    let previous = await findSeedReservation(db, id);
    if (!previous) {
      try {
        await verifyProposalTerms(context, id, terms);
        const funding = await seed.prepareSeed(id, terms);
        const command = await loadCommand();
        await saveSeedAuthorization(db, id, caller.account.id, terms, userId, command);
        return { outcome: 'reserved', funding, command } as const;
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 409) throw error;
        previous = await findSeedReservation(db, id);
        if (!previous) throw error;
      }
    }
    if (previous.operator_account_id !== caller.account.id) throw new AccessDenied();
    if (previous.ledger_user_id !== userId || !isSameProposal(previous.terms, terms))
      throw new HttpError(409, 'The request ID belongs to another proposal');
    if (previous.command_rejected) throw createRejection();
    if (!previous.proposal_cid) throw createPendingError();
    return { outcome: 'published' } as const;
  }
  const authorized = await reserveSeed();
  if (authorized.outcome === 'published') return { requestId: id };

  async function submitCommands({ commandId, beginOffset }: PoolProposalCommand, commands: readonly Command[]) {
    if (isReviewClosed(Date.parse(terms.settlementDeadline))) {
      await saveProposalProgress(db, id, { command_rejected: true });
      throw new HttpError(409, 'The review window closed before submission');
    }
    const submitted = await operatorLedger
      .submit([terms.operator], [terms.dvv], commands, { commandId, deduplicationOffset: beginOffset })
      .catch(async (cause: unknown) => {
        if (!toLedgerRejection(cause)) throw createPendingError(cause);
        await saveProposalProgress(db, id, { command_rejected: true });
        throw createRejection(cause);
      });
    if (submitted.commandId !== commandId) throw createPendingError();
    const history = await scanHistory(
      operatorLedger,
      beginOffset,
      () => ({ scope: 'parties', parties: [terms.operator] }),
      [],
      (tx) => (tx.commandId === commandId && tx.updateId === submitted.updateId ? tx : undefined),
    ).catch((cause: unknown) => {
      throw createPendingError(cause);
    });
    if (history.outcome !== 'found') throw createPendingError();
    return history.result;
  }

  const funded = await submitCommands(authorized.command, authorized.funding);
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
  const context = await requireProposalOperator(db, caller, terms, true);
  await verifyProposalTerms(context, id, terms);
  const proposal = await seed.prepareProposal(id, terms, allocations);
  const proposalCommand = await loadCommand();
  await saveProposalProgress(db, id, { proposal_command: JSON.stringify(proposalCommand) });
  const proposed = await submitCommands(proposalCommand, [proposal]);
  const cid = await seed.findProposalCid(proposed, terms);
  if (!cid) throw createPendingError();
  await saveProposalProgress(db, id, { proposal_cid: cid, status: 'PENDING' });
  return { requestId: id };
}

/** The operator's delegated pools, none without a delegation. */
export const getDelegatedPools = (result: OperatorPoolsResult) => (result.outcome === 'delegated' ? result.pools : []);

/** Lists the trader's venue catalogue or the operator's delegated pools. */
export async function listPools({ loadOperatorPools, listTraderPools }: PoolQueries, caller: Caller) {
  if (caller.account.role === 'TRADER') return listTraderPools(caller);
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
