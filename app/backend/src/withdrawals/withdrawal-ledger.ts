import {
  createLiquidityExercise,
  findHolding,
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  toWithdrawalSettlementId,
  WithdrawalTerms,
} from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { VerifiedParty } from '../onboarding/workflow.js';
import {
  createHoldingMissing,
  createRequestHistory,
  requestLedger,
  type RequestPool,
} from '../liquidity-requests/request-ledger.js';

async function prepareWithdrawal(trader: Caller, party: VerifiedParty, pool: RequestPool, terms: WithdrawalTerms) {
  const command = await requestLedger.loadRequestCommand(party, pool);
  const lpInstrument = { admin: pool.lp.admin, id: pool.lp.id };
  // A linked wallet reads its party's LP holdings on its own participant and selects one before it submits.
  if (party.wallet === 'cip103') return { wallet: party.wallet, command, lpInstrument } as const;
  const candidates = await requestLedger.listTraderHoldings(trader, party.partyId);
  const lpHoldingCid = findHolding(candidates, party.partyId, lpInstrument, terms.lpAmount);
  if (!lpHoldingCid) throw createHoldingMissing('withdrawal', terms.lpAmount, lpInstrument.id);
  const holdings = { lpHoldingCid };
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, holdings);
  const snap = await requestLedger.prepareSnapRequest(trader, command, exercise, terms);
  return { wallet: party.wallet, command, holdings, snap } as const;
}

const withdrawalHistory = createRequestHistory(
  'withdrawal',
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  WithdrawalTerms,
  toWithdrawalSettlementId,
);
export const parseWithdrawalSettlementId = withdrawalHistory.parseSettlementId;

/** Quotes and prepares the trader's withdrawal, and finds the allocations of recorded requests as the venue. */
export const withdrawalLedger = {
  findWithdrawalPool: requestLedger.findRequestPool,
  loadLedgerEnd: requestLedger.loadLedgerEnd,
  prepareWithdrawal,
  executeWithdrawal: requestLedger.executeRequest,
  findWithdrawalAllocations: withdrawalHistory.findAllocations,
  isRecordTimePast: requestLedger.isRecordTimePast,
};
