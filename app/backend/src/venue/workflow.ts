import { getPoolProposalError, type PoolProposalTerms } from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError, NotFound } from '../platform/errors.js';
import { minDeadlineMs } from './helpers.js';
import type { OperatorPools, OperatorPoolsResult, TraderPools } from './pools.js';
import { listOperatorProposals, savePoolPause } from './store.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  listTraderPools: TraderPools;
}

export type VenueServices = PoolQueries & { readonly db: Db };

async function requireProposalOperator(db: Db, caller: Caller) {
  const { requireOperatorParty, loadVenueDvv } = await import('./pools.js');
  const operator = await requireOperatorParty(db, caller);
  const dvv = await loadVenueDvv(operator);
  if (!dvv) throw new AccessDenied();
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
  const { operator, dvv, ledger } = await requireProposalOperator(db, caller);
  if (terms.operator !== operator || terms.dvv !== dvv) throw new AccessDenied();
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
    deadline - Date.now() <= minDeadlineMs
  )
    throw new HttpError(409, 'The deadline is outside the review window. Review the pair again.');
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
