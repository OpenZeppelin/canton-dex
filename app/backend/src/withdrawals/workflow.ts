import {
  calculateWithdrawalQuote,
  isSameWithdrawalQuote,
  toWithdrawalSettlementId,
  toWithdrawalTerms,
  type WithdrawalPreparation,
  type WithdrawalQuote,
} from '@canton-dex/shared';
import {
  createPoolCannotQuote,
  createRequestStore,
  createRequestWorkflow,
  requireSigningParty,
  type RequestServices,
} from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { withdrawalLedger } from './withdrawal-ledger.js';
import { loadWithdrawalRequestPage, saveWithdrawalPreparation } from './store.js';

/** The withdrawal kind of the shared liquidity request workflow. */
function createWithdrawalServices({
  db,
  ledger,
}: {
  readonly db: Db;
  readonly ledger: typeof withdrawalLedger;
}): RequestServices<WithdrawalQuote, WithdrawalPreparation, 'withdrawal'> {
  return {
    ...createRequestStore(db, 'withdrawal'),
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
    loadLedgerEnd: () => ledger.loadLedgerEnd(),
    execute: (...execution) => ledger.executeWithdrawal(...execution),
    findAllocations: (stored) => ledger.findWithdrawalAllocations(stored),
    isRecordTimePast: (...checkpoint) => ledger.isRecordTimePast(...checkpoint),
    savePreparation: (traderAccountId, stored) => saveWithdrawalPreparation(db, traderAccountId, stored),
  };
}

export const {
  quote: quoteWithdrawal,
  prepare: prepareWithdrawal,
  submit: submitWithdrawal,
  reconcile: reconcileWithdrawal,
  record: recordWithdrawalRequests,
  list: listWithdrawalRequests,
} = createRequestWorkflow(createWithdrawalServices, loadWithdrawalRequestPage);
