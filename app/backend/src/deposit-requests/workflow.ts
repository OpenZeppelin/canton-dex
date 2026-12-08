import {
  calculateDepositQuote,
  toDepositSettlementId,
  getDepositTermsKey,
  isQuantized,
  toDepositTerms,
  isPreparationExpired,
  isSameDepositQuote,
  LIQUIDITY_SETTLEMENT_WINDOW_MS,
  type DepositPreparation,
  type DepositQuote,
  type DepositQuoteInput,
  type DepositRequest,
  type DepositRequestInput,
  type LiquidityRequestListQuery,
  type DepositRequestPage,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
} from '@canton-dex/shared';
import { getLedgerErrorStatus, signingWindowMs } from '../canton/helpers.js';
import { verifyWalletSignature } from '../canton/party-topology.js';
import type { Caller } from '../iam/authentication.js';
import { throwTopologyError } from '../onboarding/party-topology.js';
import type { Db, StoredDepositPreparation } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import { getSubmissionDeadline, listOperatorRequests, requireSigningParty } from '../liquidity-requests/workflow.js';
import type { depositLedger } from './deposit-ledger.js';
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

const createRequestConflict = () => new HttpError(409, 'This deposit request ID is already in use');
const createQuoteChanged = () =>
  new HttpError(409, 'The deposit quote changed or expired. Review a new quote.', 'DEPOSIT_QUOTE_CHANGED');

async function loadDepositQuote(
  { db, ledger }: DepositSigningServices,
  trader: Caller,
  input: DepositQuoteInput,
  deadline?: string,
) {
  const party = await requireSigningParty(db, trader);
  const pool = await ledger.findDepositPool(party.partyId, input.poolId);
  if (!pool) throw new AccessDenied();
  const result = calculateDepositQuote(input, pool);
  if (result.outcome === 'invalid-pool')
    throw new HttpError(409, 'The pool cannot quote a deposit with its current reserves or token precision');
  if (result.outcome === 'invalid-slippage') throw new HttpError(400, 'Invalid deposit slippage', 'INVALID_REQUEST');
  if (result.outcome !== 'quoted')
    throw new HttpError(400, 'This amount cannot be matched at the pool token precision', 'INVALID_REQUEST');
  const settlementDeadline = deadline ?? new Date(Date.now() + LIQUIDITY_SETTLEMENT_WINDOW_MS).toISOString();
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
): Promise<DepositPreparation | LiquidityRequestStatus> {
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
    if (remainingMs < signingWindowMs || remainingMs > LIQUIDITY_SETTLEMENT_WINDOW_MS) throw createQuoteChanged();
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

async function confirmDeposit(
  { db, ledger }: DepositSigningServices,
  stored: StoredDepositPreparation,
  confirmed: boolean,
): Promise<LiquidityRequestStatus> {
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
  { signature }: LiquidityRequestSubmission,
): Promise<LiquidityRequestStatus> {
  const { stored, confirmed } = await requireStoredDeposit(services.db, trader, requestId);
  const { preparation } = stored;
  if (preparation.wallet !== 'snap') throw new AccessDenied();
  const prior = await confirmDeposit(services, stored, confirmed);
  if (prior.outcome !== 'pending' || isPreparationExpired(preparation.snap.expiresAt)) return prior;
  const party = await requireSigningParty(services.db, trader);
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

export function listDepositRequests(
  services: DepositRequestServices,
  operator: Caller,
  query: LiquidityRequestListQuery,
): Promise<DepositRequestPage> {
  return listOperatorRequests(services, operator, (pools) => loadDepositRequestPage(services.db, pools, query));
}
