import {
  calculateDepositQuote,
  toDepositSettlementId,
  getDepositTermsKey,
  isQuantized,
  toDepositTerms,
  isPreparationExpired,
  isSameDepositQuote,
  type DepositPreparation,
  type DepositQuote,
  type DepositQuoteInput,
  type DepositRequest,
  type DepositRequestInput,
  type DepositRequestListQuery,
  type DepositRequestPage,
  type DepositStatus,
  type DepositSubmission,
} from '@canton-dex/shared';
import { getLedgerErrorStatus, ledgerTimeToleranceMs, signingWindowMs } from '../canton/helpers.js';
import { verifyWalletSignature } from '../canton/party-topology.js';
import type { Caller } from '../iam/authentication.js';
import { throwTopologyError } from '../onboarding/party-topology.js';
import { getPartyPath, getVerifiedPartyId, selectOwnOnboarding } from '../onboarding/store.js';
import { requireApproval } from '../onboarding/workflow.js';
import type { Db, StoredDepositPreparation } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import type { DepositParty, depositLedger } from './deposit-ledger.js';
import {
  findDepositRequest,
  insertOrFindDepositRequest,
  findDepositPreparation,
  loadDepositRequestPage,
  saveDepositConfirmation,
  saveDepositPreparation,
} from './store.js';

export type DepositRequestServices = PoolQueries & { readonly db: Db };
type DepositSigningServices = { readonly db: Db; readonly ledger: typeof depositLedger };

const settlementWindowMs = 10 * 60_000;
const createRequestConflict = () => new HttpError(409, 'This deposit request ID is already in use');
const createQuoteChanged = () =>
  new HttpError(409, 'The deposit quote changed or expired. Review a new quote.', 'DEPOSIT_QUOTE_CHANGED');

async function requireDepositParty(db: Db, trader: Caller): Promise<DepositParty> {
  const row = await selectOwnOnboarding(db, trader.account.id).executeTakeFirst();
  if (row) requireApproval(row);
  const partyId = row && getVerifiedPartyId(row);
  if (row && partyId) {
    const path = getPartyPath(row);
    if (path === 'registered' && row.topology) return { wallet: 'snap', ...row.topology };
    if (path === 'linked' && row.party_challenge)
      return { wallet: 'cip103', partyId, synchronizerId: row.party_challenge.synchronizerId };
  }
  throw new HttpError(409, 'Verify your party before requesting a deposit', 'PARTY_REQUIRED');
}

async function loadDepositQuote(
  { db, ledger }: DepositSigningServices,
  trader: Caller,
  input: DepositQuoteInput,
  deadline?: string,
) {
  const party = await requireDepositParty(db, trader);
  const pool = await ledger.findDepositPool(party.partyId, input.poolId);
  if (!pool) throw new AccessDenied();
  const result = calculateDepositQuote(input, pool);
  if (result.outcome === 'invalid-pool')
    throw new HttpError(409, 'The pool cannot quote a deposit with its current reserves or token precision');
  if (result.outcome === 'invalid-slippage') throw new HttpError(400, 'Invalid deposit slippage', 'INVALID_REQUEST');
  if (result.outcome !== 'quoted')
    throw new HttpError(400, 'This amount cannot be matched at the pool token precision', 'INVALID_REQUEST');
  const settlementDeadline = deadline ?? new Date(Date.now() + settlementWindowMs).toISOString();
  return { party, pool, quote: { input, stateCid: pool.stateCid, ...result.amounts, settlementDeadline } };
}

export async function quoteDeposit(services: DepositSigningServices, trader: Caller, input: DepositQuoteInput) {
  return (await loadDepositQuote(services, trader, input)).quote;
}

export async function prepareDeposit(
  services: DepositSigningServices,
  trader: Caller,
  requestId: string,
  reviewed: DepositQuote,
): Promise<DepositPreparation | DepositStatus> {
  const { db, ledger } = services;
  const { input, settlementDeadline } = reviewed;
  const deadline = Date.parse(settlementDeadline);
  if (new Date(deadline).toJSON() !== settlementDeadline) throw createQuoteChanged();
  const traderAccountId = trader.account.id;
  const existing = await findDepositPreparation(db, requestId);
  if (existing && existing.traderAccountId !== traderAccountId) throw createRequestConflict();
  let saved = existing;
  if (!existing?.stored) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < signingWindowMs || remainingMs > settlementWindowMs) throw createQuoteChanged();
    const { party, pool, quote } = await loadDepositQuote(services, trader, input, settlementDeadline);
    if (!isSameDepositQuote(quote, reviewed)) throw createQuoteChanged();
    const terms = toDepositTerms(requestId, quote);
    const beginOffset = await ledger.loadDepositOffset();
    const walletCommand = await ledger.prepareDeposit(trader, party, pool, terms);
    saved = await saveDepositPreparation(db, traderAccountId, {
      preparation: { outcome: 'prepared', requestId, quote, ...walletCommand },
      beginOffset,
      settlementId: toDepositSettlementId(terms),
    });
  }
  if (!saved?.stored || !isSameDepositQuote(saved.stored.preparation.quote, reviewed)) throw createRequestConflict();
  const { preparation } = saved.stored;
  if (existing?.stored || saved.confirmed) {
    const status = await confirmDeposit(services, saved.stored, saved.confirmed);
    if (
      status.outcome !== 'pending' ||
      (preparation.wallet === 'snap' && isPreparationExpired(preparation.snap.expiresAt))
    )
      return status;
    if (deadline - Date.now() < signingWindowMs) throw createQuoteChanged();
  }
  return preparation;
}

/**
 * The last record time at which the deposit can still commit. A signed Snap transaction expires at its maximum record
 * time. A CIP-0103 wallet submits its own transaction, which the choice accepts only before the settlement deadline in
 * ledger time, and Canton records it within the tolerance of that ledger time.
 */
function getSubmissionDeadline(preparation: DepositPreparation): string {
  if (preparation.wallet === 'snap') return preparation.snap.expiresAt;
  return new Date(Date.parse(preparation.quote.settlementDeadline) + ledgerTimeToleranceMs).toISOString();
}

async function confirmDeposit(
  { db, ledger }: DepositSigningServices,
  stored: StoredDepositPreparation,
  confirmed: boolean,
): Promise<DepositStatus> {
  const { preparation } = stored;
  const { requestId, command } = preparation;
  if (confirmed) return { outcome: 'confirmed', requestId };
  const submissionDeadline = getSubmissionDeadline(preparation);
  // Read the participant's checkpoint before scanning through that point for the final time.
  const expired =
    isPreparationExpired(submissionDeadline) &&
    (await ledger.hasRecordedAfter(command.synchronizerId, submissionDeadline));
  const allocations = await ledger.findDepositAllocations(stored);
  if (!allocations) return { outcome: expired ? 'expired' : 'pending', requestId };
  await saveDepositConfirmation(db, requestId, allocations);
  return { outcome: 'confirmed', requestId };
}

async function requireStoredDeposit(db: Db, trader: Caller, requestId: string) {
  const row = await findDepositPreparation(db, requestId);
  if (!row?.stored || row.traderAccountId !== trader.account.id)
    throw new HttpError(404, 'No deposit request with this ID');
  return { stored: row.stored, confirmed: row.confirmed };
}

export async function reconcileDeposit(services: DepositSigningServices, trader: Caller, requestId: string) {
  const { stored, confirmed } = await requireStoredDeposit(services.db, trader, requestId);
  return confirmDeposit(services, stored, confirmed);
}

export async function submitDeposit(
  services: DepositSigningServices,
  trader: Caller,
  requestId: string,
  { signature }: DepositSubmission,
): Promise<DepositStatus> {
  const { stored, confirmed } = await requireStoredDeposit(services.db, trader, requestId);
  const { preparation } = stored;
  if (preparation.wallet !== 'snap') throw new AccessDenied();
  const prior = await confirmDeposit(services, stored, confirmed);
  if (prior.outcome !== 'pending' || isPreparationExpired(preparation.snap.expiresAt)) return prior;
  const party = await requireDepositParty(services.db, trader);
  const { snap, command } = preparation;
  if (party.wallet !== 'snap' || party.partyId !== command.partyId || party.synchronizerId !== command.synchronizerId)
    throw new AccessDenied();
  try {
    verifyWalletSignature(party.publicKey, snap.hash, signature);
  } catch (error) {
    throwTopologyError(error);
  }
  const failure = await services.ledger
    .executeDeposit(trader, party, snap.preparedTransaction, signature)
    .catch(getLedgerErrorStatus);
  const status = await confirmDeposit(services, stored, false);
  // A retried command can fail even when its first submission committed.
  if (status.outcome === 'pending' && failure === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected the signed deposit. Review a new quote.', 'DEPOSIT_REJECTED');
  return status;
}

export async function recordDepositRequest(
  { db, listTraderPools }: DepositRequestServices,
  trader: Caller,
  requestId: string,
  input: DepositRequestInput,
): Promise<DepositRequest> {
  const traderAccountId = trader.account.id;
  const existing = await findDepositRequest(db, requestId);
  if (existing?.traderAccountId !== traderAccountId) {
    const pool = (await listTraderPools(trader)).find(({ poolId }) => poolId === input.poolId);
    if (!pool?.hasPoolAccess) throw new AccessDenied();
    // The ledger refuses a deposit whose amounts are finer than the tokens, so such a request could never settle.
    if (!isQuantized(input.baseAmount, pool.baseDecimals) || !isQuantized(input.quoteAmount, pool.quoteDecimals))
      throw new HttpError(400, 'A deposit amount has more decimal places than its token', 'INVALID_REQUEST');
  }
  const recorded = existing ?? (await insertOrFindDepositRequest(db, requestId, traderAccountId, input));
  if (recorded.traderAccountId !== traderAccountId || getDepositTermsKey(recorded) !== getDepositTermsKey(input))
    throw createRequestConflict();
  return recorded;
}

export async function listDepositRequests(
  { db, loadOperatorPools }: DepositRequestServices,
  operator: Caller,
  query: DepositRequestListQuery,
): Promise<DepositRequestPage> {
  const result = await loadOperatorPools(operator);
  const pools = result.outcome === 'delegated' ? result.pools : [];
  const page = await loadDepositRequestPage(db, pools, query);
  if (page.outcome === 'invalid-cursor') throw new HttpError(400, 'Invalid deposit request cursor', 'INVALID_REQUEST');
  return { items: page.items, nextCursor: page.nextCursor, pools };
}
