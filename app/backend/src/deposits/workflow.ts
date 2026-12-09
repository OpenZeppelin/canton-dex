import {
  calculateDepositQuote,
  isSameDepositQuote,
  toDepositSettlementId,
  toDepositTerms,
  type DepositPreparation,
  type DepositQuote,
  type DepositQuoteInput,
  type DepositRequestPage,
  type LiquidityRequestListQuery,
  type LiquidityRequestSubmission,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import { takeUnrecordedRequests, saveRecordedRequest } from '../liquidity-requests/store.js';
import {
  recordLiquidityRequests,
  createPoolCannotQuote,
  listOperatorRequests,
  prepareRequest,
  quoteRequest,
  reconcileRequest,
  requireSigningParty,
  submitRequest,
  type RequestKind,
} from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { PoolQueries } from '../venue/workflow.js';
import type { depositLedger } from './deposit-ledger.js';
import { findDepositPreparation, loadDepositRequestPage, saveDepositPreparation } from './store.js';

export type DepositRequestServices = PoolQueries & { readonly db: Db };
type DepositLedgerServices = { readonly db: Db; readonly ledger: typeof depositLedger };

/** The deposit kind of the shared liquidity request workflow. */
function createDepositServices({
  db,
  ledger,
}: DepositLedgerServices): RequestKind<DepositQuote, DepositPreparation, 'deposit'> {
  return {
    kind: 'deposit',
    db,
    async requireQuote(trader, input, settlementDeadline) {
      const party = await requireSigningParty(db, trader);
      const pool = await ledger.findDepositPool(party.partyId, input.poolId);
      if (!pool) throw new AccessDenied();
      const result = calculateDepositQuote(input, pool);
      if (result.outcome === 'invalid-pool') throw createPoolCannotQuote('deposit');
      if (result.outcome === 'invalid-slippage')
        throw new HttpError(400, 'Invalid deposit slippage', 'INVALID_REQUEST');
      if (result.outcome !== 'quoted')
        throw new HttpError(400, 'This amount cannot be matched at the pool token precision', 'INVALID_REQUEST');
      return { party, pool, quote: { input, stateCid: pool.stateCid, ...result.amounts, settlementDeadline } };
    },
    isSameQuote: isSameDepositQuote,
    async prepare(trader, party, pool, requestId, quote) {
      const terms = toDepositTerms(requestId, quote);
      const walletCommand = await ledger.prepareDeposit(trader, party, pool, terms);
      const preparation = { outcome: 'prepared', requestId, quote, ...walletCommand } as const;
      return { preparation, settlementId: toDepositSettlementId(terms) };
    },
    loadLedgerEnd: () => ledger.loadLedgerEnd(),
    execute: (...execution) => ledger.executeDeposit(...execution),
    findAllocations: (stored) => ledger.findDepositAllocations(stored),
    isRecordTimePast: (...checkpoint) => ledger.isRecordTimePast(...checkpoint),
    findPreparation: (requestId) => findDepositPreparation(db, requestId),
    savePreparation: (traderAccountId, stored) => saveDepositPreparation(db, traderAccountId, stored),
    saveRecordedRequest: (requestId, recorded) => saveRecordedRequest(db, 'deposit', requestId, recorded),
    takeUnrecordedRequests: (...claim) => takeUnrecordedRequests(db, 'deposit', ...claim),
  };
}

export const quoteDeposit = (services: DepositLedgerServices, trader: Caller, input: DepositQuoteInput) =>
  quoteRequest(createDepositServices(services), trader, input);

export const prepareDeposit = (
  services: DepositLedgerServices,
  trader: Caller,
  requestId: string,
  reviewed: DepositQuote,
) => prepareRequest(createDepositServices(services), trader, requestId, reviewed);

export const reconcileDeposit = (services: DepositLedgerServices, trader: Caller, requestId: string) =>
  reconcileRequest(createDepositServices(services), trader, requestId);

/** Records the deposit requests whose allocations Canton holds, even if the trader disconnects first. */
export const recordDepositRequests = (
  services: DepositLedgerServices,
  onError: (error: unknown, requestId: string) => void,
) => recordLiquidityRequests(createDepositServices(services), onError);

export const submitDeposit = (
  services: DepositLedgerServices,
  trader: Caller,
  requestId: string,
  submission: LiquidityRequestSubmission,
) => submitRequest(createDepositServices(services), trader, requestId, submission);

export function listDepositRequests(
  services: DepositRequestServices,
  operator: Caller,
  query: LiquidityRequestListQuery,
): Promise<DepositRequestPage> {
  return listOperatorRequests(services, operator, (pools) => loadDepositRequestPage(services.db, pools, query));
}
