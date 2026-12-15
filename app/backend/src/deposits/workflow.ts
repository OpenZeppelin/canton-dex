import {
  calculateDepositQuote,
  isSameDepositQuote,
  toDepositSettlementId,
  toDepositTerms,
  type DepositPreparation,
  type DepositQuote,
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
import type { depositLedger } from './deposit-ledger.js';
import { loadDepositRequestPage, saveDepositPreparation } from './store.js';

/** The deposit kind of the shared liquidity request workflow. */
function createDepositServices({
  db,
  ledger,
}: {
  readonly db: Db;
  readonly ledger: typeof depositLedger;
}): RequestServices<DepositQuote, DepositPreparation, 'deposit'> {
  return {
    ...createRequestStore(db, 'deposit'),
    async requireQuote(trader, input, settlementDeadline) {
      const party = await requireSigningParty(db, trader);
      const pool = await ledger.findDepositPool(party.partyId, input.poolId);
      if (!pool) throw new AccessDenied();
      const result = calculateDepositQuote(input, pool);
      if (result.outcome === 'invalid-pool') throw createPoolCannotQuote('deposit');
      if (result.outcome === 'invalid-tolerance')
        throw new HttpError(400, 'Invalid deposit tolerance', 'INVALID_REQUEST');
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
    savePreparation: (traderAccountId, stored) => saveDepositPreparation(db, traderAccountId, stored),
  };
}

export const {
  quote: quoteDeposit,
  prepare: prepareDeposit,
  submit: submitDeposit,
  reconcile: reconcileDeposit,
  record: recordDepositRequests,
  list: listDepositRequests,
} = createRequestWorkflow(createDepositServices, loadDepositRequestPage);
