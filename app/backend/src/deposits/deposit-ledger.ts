import {
  createLiquidityExercise,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  selectDepositHoldings,
  toDepositSettlementId,
  DepositTerms,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { VerifiedParty } from '../onboarding/workflow.js';
import {
  createHoldingMissing,
  createRequestHistory,
  requestLedger,
  type RequestPool,
} from '../liquidity-requests/request-ledger.js';

async function prepareDeposit(trader: Caller, party: VerifiedParty, pool: RequestPool, terms: DepositTerms) {
  const command = await requestLedger.loadRequestCommand(party, pool);
  const instruments = {
    base: { admin: pool.base.admin, id: pool.base.id },
    quote: { admin: pool.quote.admin, id: pool.quote.id },
  };
  // A linked wallet reads its party's holdings on its own participant and selects them before it submits.
  if (party.wallet === 'cip103') return { wallet: party.wallet, command, instruments } as const;
  const candidates = await requestLedger.listTraderHoldings(trader, party.partyId);
  const selection = selectDepositHoldings(candidates, party.partyId, instruments, terms);
  if (selection.outcome === 'missing') throw createHoldingMissing('deposit', selection.amount, selection.instrumentId);
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, terms, selection.holdings);
  const snap = await requestLedger.prepareSnapRequest(trader, command, exercise, terms);
  return { wallet: party.wallet, command, holdings: selection.holdings, snap } as const;
}

const depositHistory = createRequestHistory(
  'deposit',
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  DepositTerms,
  toDepositSettlementId,
);
export const parseDepositSettlementId = depositHistory.parseSettlementId;

/** Quotes and prepares the trader's deposit, and finds the allocations of recorded requests as the venue. */
export const depositLedger = {
  findDepositPool: requestLedger.findRequestPool,
  loadLedgerEnd: requestLedger.loadLedgerEnd,
  prepareDeposit,
  executeDeposit: requestLedger.executeRequest,
  findDepositAllocations: depositHistory.findAllocations,
  isRecordTimePast: requestLedger.isRecordTimePast,
};
