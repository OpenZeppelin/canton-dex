import {
  createLiquidityExercise,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  selectDepositHoldings,
  toDepositSettlementId,
  DepositTerms,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import type { Caller } from '../iam/authentication.js';
import { HttpError } from '../platform/errors.js';
import {
  requestLedger,
  type RequestAllocationQuery,
  type RequestPool,
  type SigningParty,
} from '../liquidity-requests/request-ledger.js';

async function prepareDeposit(trader: Caller, party: SigningParty, pool: RequestPool, terms: DepositTerms) {
  const command = await requestLedger.loadRequestCommand(party, pool);
  const instruments = {
    base: { admin: pool.base.admin, id: pool.base.id },
    quote: { admin: pool.quote.admin, id: pool.quote.id },
  };
  // A linked wallet reads its party's holdings on its own participant and selects them before it submits.
  if (party.wallet === 'cip103') return { wallet: party.wallet, command, instruments } as const;
  const candidates = await requestLedger.listTraderHoldings(trader, party.partyId);
  const selection = selectDepositHoldings(candidates, party.partyId, instruments, terms);
  if (selection.outcome === 'missing')
    throw new HttpError(
      409,
      `This deposit needs one available holding of at least ${selection.amount} ${selection.instrumentId}`,
    );
  const exercise = createLiquidityExercise(command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, terms, selection.holdings);
  const snap = await requestLedger.prepareSnapRequest(trader, party, command, exercise, terms);
  return { wallet: party.wallet, command, holdings: selection.holdings, snap } as const;
}

function parseDepositSettlementId(terms: Record<string, unknown>) {
  if (!Value.Check(DepositTerms, terms)) throw new Error('Invalid deposit terms in the ledger history');
  return toDepositSettlementId(terms);
}

/** Quotes and prepares the trader's deposit, and observes confirmed allocations as the venue. */
export const depositLedger = {
  findDepositPool: requestLedger.findRequestPool,
  loadDepositOffset: requestLedger.loadRequestOffset,
  prepareDeposit,
  executeDeposit: requestLedger.executeRequest,
  findDepositAllocations: (query: Omit<RequestAllocationQuery, 'choice' | 'parseSettlementId'>) =>
    requestLedger.findRequestAllocations({
      ...query,
      choice: REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
      parseSettlementId: parseDepositSettlementId,
    }),
  hasRecordedAfter: requestLedger.hasRecordedAfter,
};
