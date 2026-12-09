import {
  calculateWithdrawalQuote,
  isSameWithdrawalQuote,
  toWithdrawalSettlementId,
  toWithdrawalTerms,
  type LiquidityRequestListQuery,
  type LiquidityRequestSubmission,
  type WithdrawalPreparation,
  type WithdrawalQuote,
  type WithdrawalQuoteInput,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { claimRequestsToConfirm, saveRequestConfirmation } from '../liquidity-requests/store.js';
import {
  confirmLockedRequests,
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
import { findWithdrawalPreparation, loadWithdrawalRequestPage, saveWithdrawalPreparation } from './store.js';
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
        throw new HttpError(
          400,
          'This LP amount exceeds the pool supply or pays nothing of a pool token',
          'INVALID_REQUEST',
        );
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
    saveConfirmation: (requestId, confirmation) => saveRequestConfirmation(db, 'withdrawal', requestId, confirmation),
    claimRequestsToConfirm: (...claim) => claimRequestsToConfirm(db, 'withdrawal', ...claim),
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

/** Confirms the withdrawals whose LP allocation Canton holds, even if the trader disconnects first. */
export const confirmLockedWithdrawals = (
  services: WithdrawalSigningServices,
  onError: (error: unknown, requestId: string) => void,
) => confirmLockedRequests(createWithdrawalServices(services), onError);

export const submitWithdrawal = (
  services: WithdrawalSigningServices,
  trader: Caller,
  requestId: string,
  submission: LiquidityRequestSubmission,
) => submitRequest(createWithdrawalServices(services), trader, requestId, submission);

/** One page of withdrawal requests in the operator's delegated pools, newest first, with those pools. */
export function listWithdrawalRequests(
  services: WithdrawalRequestServices,
  operator: Caller,
  query: LiquidityRequestListQuery,
): Promise<WithdrawalRequestPage> {
  return listOperatorRequests(services, operator, (pools) => loadWithdrawalRequestPage(services.db, pools, query));
}
