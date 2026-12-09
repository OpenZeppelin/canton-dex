import {
  createLiquidityExercise,
  findHolding,
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  toWithdrawalSettlementId,
  WithdrawalTerms,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import type { Caller } from '../iam/authentication.js';
import {
  createHoldingMissing,
  requestLedger,
  type RequestAllocationQuery,
  type RequestPool,
  type SigningParty,
} from '../liquidity-requests/request-ledger.js';

async function prepareWithdrawal(trader: Caller, party: SigningParty, pool: RequestPool, terms: WithdrawalTerms) {
  const command = await requestLedger.loadRequestCommand(party, pool);
  const lpInstrument = { admin: pool.lp.admin, id: pool.lp.id };
  // A linked wallet reads its party's LP holdings on its own participant and selects one before it submits.
  if (party.wallet === 'cip103') return { wallet: party.wallet, command, lpInstrument } as const;
  const candidates = await requestLedger.listTraderHoldings(trader, party.partyId);
  const lpHoldingCid = findHolding(candidates, party.partyId, lpInstrument, terms.lpAmount);
  if (!lpHoldingCid) throw createHoldingMissing('withdrawal', terms.lpAmount, lpInstrument.id);
  const holdings = { lpHoldingCid };
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, holdings);
  const snap = await requestLedger.prepareSnapRequest(trader, party, command, exercise, terms);
  return { wallet: party.wallet, command, holdings, snap } as const;
}

export function parseWithdrawalSettlementId(terms: Record<string, unknown>) {
  if (!Value.Check(WithdrawalTerms, terms)) throw new Error('Invalid withdrawal terms in the ledger history');
  return toWithdrawalSettlementId(terms);
}

/** Quotes and prepares the trader's withdrawal, and finds the allocations of recorded requests as the venue. */
export const withdrawalLedger = {
  findWithdrawalPool: requestLedger.findRequestPool,
  loadLedgerEnd: requestLedger.loadLedgerEnd,
  prepareWithdrawal,
  executeWithdrawal: requestLedger.executeRequest,
  findWithdrawalAllocations: (query: Omit<RequestAllocationQuery<'withdrawal'>, 'choice' | 'parseSettlementId'>) =>
    requestLedger.findRequestAllocations({
      ...query,
      choice: REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
      parseSettlementId: parseWithdrawalSettlementId,
    }),
  isRecordTimePast: requestLedger.isRecordTimePast,
};
