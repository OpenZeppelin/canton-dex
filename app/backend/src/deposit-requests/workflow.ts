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
import { saveRequestConfirmation } from '../liquidity-requests/store.js';
import {
  confirmRequest,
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
import type { depositLedger } from './deposit-ledger.js';
import {
  claimDepositsToConfirm,
  findDepositPreparation,
  loadDepositRequestPage,
  markDepositConfirmationExpired,
  saveDepositPreparation,
} from './store.js';

export type DepositRequestServices = PoolQueries & { readonly db: Db };
type DepositSigningServices = { readonly db: Db; readonly ledger: typeof depositLedger };

/** The deposit kind of the shared liquidity request workflow. */
function createDepositServices({
  db,
  ledger,
}: DepositSigningServices): RequestKindServices<DepositQuote, DepositPreparation, 'deposit'> {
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
    loadOffset: () => ledger.loadDepositOffset(),
    execute: (...execution) => ledger.executeDeposit(...execution),
    findAllocations: (stored) => ledger.findDepositAllocations(stored),
    hasRecordedAfter: (...checkpoint) => ledger.hasRecordedAfter(...checkpoint),
    findPreparation: (requestId) => findDepositPreparation(db, requestId),
    savePreparation: (traderAccountId, stored) => saveDepositPreparation(db, traderAccountId, stored),
    saveConfirmation: (requestId, confirmation) =>
      saveRequestConfirmation(db, 'deposit_requests', requestId, confirmation),
  };
}

export const quoteDeposit = (services: DepositSigningServices, trader: Caller, input: DepositQuoteInput) =>
  quoteRequest(createDepositServices(services), trader, input);

export const prepareDeposit = (
  services: DepositSigningServices,
  trader: Caller,
  requestId: string,
  reviewed: DepositQuote,
) => prepareRequest(createDepositServices(services), trader, requestId, reviewed);

export const reconcileDeposit = (services: DepositSigningServices, trader: Caller, requestId: string) =>
  reconcileRequest(createDepositServices(services), trader, requestId);

const CONFIRMATION_BATCH_SIZE = 8;
const CONFIRMATION_RETRY_MS = 5_000;

/**
 * Confirms the deposits whose allocations Canton holds, even if the trader disconnects before the DEX hears from
 * them, and stops checking those the ledger proves expired.
 */
export async function confirmLockedDeposits(
  services: DepositSigningServices,
  onError: (error: unknown, requestId: string) => void,
) {
  const pending = await claimDepositsToConfirm(services.db, CONFIRMATION_BATCH_SIZE, CONFIRMATION_RETRY_MS);
  const requests = createDepositServices(services);
  await Promise.all(
    pending.map(async (stored) => {
      try {
        const status = await confirmRequest(requests, stored, false);
        if (status.outcome === 'expired') await markDepositConfirmationExpired(services.db, status.requestId);
      } catch (error) {
        onError(error, stored.preparation.requestId);
      }
    }),
  );
}

export const submitDeposit = (
  services: DepositSigningServices,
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
