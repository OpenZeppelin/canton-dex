import {
  calculateWithdrawalQuote,
  getWithdrawalTermsKey,
  isSameWithdrawalQuote,
  toWithdrawalSettlementId,
  toWithdrawalTerms,
  type LiquidityRequestListQuery,
  type LiquidityRequestSubmission,
  type WithdrawalPreparation,
  type WithdrawalQuote,
  type WithdrawalQuoteInput,
  type WithdrawalRequest,
  type WithdrawalRequestInput,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { saveRequestConfirmation } from '../liquidity-requests/store.js';
import {
  createPoolCannotQuote,
  listOperatorRequests,
  prepareRequest,
  quoteRequest,
  reconcileRequest,
  requireSigningParty,
  submitRequest,
  type RequestKindServices,
} from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import {
  findWithdrawalPreparation,
  findWithdrawalRequest,
  insertOrFindWithdrawalRequest,
  loadWithdrawalRequestPage,
  saveWithdrawalPreparation,
} from './store.js';
import type { withdrawalLedger } from './withdrawal-ledger.js';

export type WithdrawalRequestServices = PoolQueries & { readonly db: Db };
type WithdrawalSigningServices = { readonly db: Db; readonly ledger: typeof withdrawalLedger };

/** The withdrawal kind of the shared liquidity request workflow. */
function createWithdrawalServices({
  db,
  ledger,
}: WithdrawalSigningServices): RequestKindServices<WithdrawalQuote, WithdrawalPreparation, 'withdrawal'> {
  return {
    kind: 'withdrawal',
    db,
    async requireQuote(trader, input, settlementDeadline) {
      const party = await requireSigningParty(db, trader);
      const pool = await ledger.findWithdrawalPool(party.partyId, input.poolId);
      if (!pool) throw new AccessDenied();
      const result = calculateWithdrawalQuote(input, pool);
      if (result.outcome === 'invalid-pool') throw createPoolCannotQuote('withdrawal');
      if (result.outcome === 'invalid-tolerance')
        throw new HttpError(400, 'Invalid withdrawal tolerance', 'INVALID_REQUEST');
      if (result.outcome !== 'quoted')
        throw new HttpError(400, 'This LP amount redeems to nothing or exceeds the pool supply', 'INVALID_REQUEST');
      return { party, pool, quote: { input, stateCid: pool.stateCid, ...result.amounts, settlementDeadline } };
    },
    isSameQuote: isSameWithdrawalQuote,
    async prepare(trader, party, pool, requestId, quote) {
      const terms = toWithdrawalTerms(requestId, quote);
      const walletCommand = await ledger.prepareWithdrawal(trader, party, pool, terms);
      const preparation = { outcome: 'prepared', requestId, quote, ...walletCommand } as const;
      return { preparation, settlementId: toWithdrawalSettlementId(terms) };
    },
    loadOffset: () => ledger.loadWithdrawalOffset(),
    execute: (...execution) => ledger.executeWithdrawal(...execution),
    findAllocations: (stored) => ledger.findWithdrawalAllocations(stored),
    hasRecordedAfter: (...checkpoint) => ledger.hasRecordedAfter(...checkpoint),
    findPreparation: (requestId) => findWithdrawalPreparation(db, requestId),
    savePreparation: (traderAccountId, stored) => saveWithdrawalPreparation(db, traderAccountId, stored),
    saveConfirmation: (requestId, confirmation) =>
      saveRequestConfirmation(db, 'withdrawal_requests', requestId, confirmation),
  };
}

export const quoteWithdrawal = (services: WithdrawalSigningServices, trader: Caller, input: WithdrawalQuoteInput) =>
  quoteRequest(createWithdrawalServices(services), trader, input);

export const prepareWithdrawal = (
  services: WithdrawalSigningServices,
  trader: Caller,
  requestId: string,
  reviewed: WithdrawalQuote,
) => prepareRequest(createWithdrawalServices(services), trader, requestId, reviewed);

export const reconcileWithdrawal = (services: WithdrawalSigningServices, trader: Caller, requestId: string) =>
  reconcileRequest(createWithdrawalServices(services), trader, requestId);

export const submitWithdrawal = (
  services: WithdrawalSigningServices,
  trader: Caller,
  requestId: string,
  submission: LiquidityRequestSubmission,
) => submitRequest(createWithdrawalServices(services), trader, requestId, submission);

/**
 * TEMPORARY(withdrawal ticket signing): the unsigned path.
 * Records an unsigned withdrawal request under the client's ID, for a pool the trader can access. A retry with
 * the same ID and equivalent terms returns the recorded request; other terms or another trader get HTTP 409.
 */
export async function recordWithdrawalRequest(
  { db, listTraderPools }: WithdrawalRequestServices,
  trader: Caller,
  requestId: string,
  input: WithdrawalRequestInput,
): Promise<WithdrawalRequest> {
  const traderAccountId = trader.account.id;
  const existing = await findWithdrawalRequest(db, requestId);
  if (existing?.traderAccountId !== traderAccountId) {
    const pool = (await listTraderPools(trader)).find(({ poolId }) => poolId === input.poolId);
    if (!pool?.hasPoolAccess) throw new AccessDenied();
  }
  const recorded = existing ?? (await insertOrFindWithdrawalRequest(db, requestId, traderAccountId, input));
  if (recorded.traderAccountId !== traderAccountId || getWithdrawalTermsKey(recorded) !== getWithdrawalTermsKey(input))
    throw new HttpError(409, 'This withdrawal request ID is already in use');
  return recorded;
}

/** One page of withdrawal requests in the operator's delegated pools, newest first, with those pools. */
export function listWithdrawalRequests(
  services: WithdrawalRequestServices,
  operator: Caller,
  query: LiquidityRequestListQuery,
): Promise<WithdrawalRequestPage> {
  return listOperatorRequests(services, operator, (pools) => loadWithdrawalRequestPage(services.db, pools, query));
}
