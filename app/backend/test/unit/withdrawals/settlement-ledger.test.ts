import { toWithdrawalTerms } from '@canton-dex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as canton from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import { createSettlementDryRun } from '../../../src/settlements/dry-run.js';
import {
  SETTLE_WITHDRAWALS_CHOICE,
  dryRunWithdrawal,
  withdrawalSettlementLedger,
} from '../../../src/withdrawals/settlement-ledger.js';
import {
  allocations,
  depositPoolId,
  mockDepositReader,
  mockDepositVenue,
  settlementPool,
  stateCid,
} from '../../deposit-fixture.js';
import { createStoredWithdrawalPreparation, createWithdrawalQuote } from '../../withdrawal-fixture.js';
import { createContract, createFakeLedger } from '../../ledger-fixture.js';
import {
  createLaterDeadline,
  createPastDeadline,
  settledRequest,
  toRequestWithQuote,
} from '../../settlement-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const { operatorLedger } = venue;
const requestId = 'withdrawal-1';
const { preparation, settlementId } = createStoredWithdrawalPreparation(requestId, depositPoolId);
const attempt: Parameters<typeof withdrawalSettlementLedger.submitSettlement>[0] = {
  poolId: depositPoolId,
  commandId: 'settle-withdrawal',
  beginOffset: 10,
  operator: 'operator',
  requests: [{ preparation, settlementId, allocations }],
};

const terms = toWithdrawalTerms(requestId, createWithdrawalQuote(depositPoolId));
const request = { trader: 'trader', terms, ...allocations };
const extraArgs = { context: { values: {} }, meta: { values: {} } };
const assetArgs = { allocation: extraArgs, settlement: extraArgs };
const item = { accessCid: 'grant', request, tokenArgs: { base: assetArgs, quote: assetArgs, lp: assetArgs } };
const batch = { venueOperator: 'operator', configCid: 'config', stateCid, requests: [item], meta: { values: {} } };
const choiceArgument = { poolCid: depositPoolId, batch };
const exercise = {
  templateId: venueTemplates.delegation.id,
  contractId: 'delegation',
  choice: SETTLE_WITHDRAWALS_CHOICE,
  choiceArgument,
};
afterEach(() => vi.restoreAllMocks());

it('submits the signed withdrawal terms under the active delegation', async () => {
  const { lookup } = mockDepositVenue();
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => ({
      created: { createdEvent: createContract('registry:Token:Token', body.contractId, {}) },
    }),
  });
  lookup.mockImplementation(api.post);
  const submit = vi
    .spyOn(operatorLedger, 'submit')
    .mockResolvedValue({ commandId: attempt.commandId } as canton.Transaction);
  await expect(withdrawalSettlementLedger.submitSettlement(attempt)).resolves.toEqual({ outcome: 'submitted' });
  expect(submit).toHaveBeenCalledExactlyOnceWith(['operator'], ['dvv'], [{ ExerciseCommand: exercise }], {
    commandId: attempt.commandId,
    deduplicationOffset: attempt.beginOffset,
    disclosedContracts: expect.any(Array) as object,
  });
});

const outcome = { baseAmount: '2.0000000000', quoteAmount: '6.0000000000', lpAmount: '3.0000000000' };
const { settledAt: effectiveAt } = settledRequest;
const settled = { stateCid: 'successor', outcomes: [{ tag: 'Settled', value: { receiptCid: 'receipt', outcome } }] };

function mockSettlementHistory(exerciseResult: object, argument = choiceArgument) {
  mockDepositReader();
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(13);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
  const event = {
    ExercisedEvent: { ...exercise, actingParties: ['operator'], choiceArgument: argument, exerciseResult },
  };
  const tx = { commandId: attempt.commandId, offset: 13, updateId: 'settlement', effectiveAt, events: [event] };
  vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: attempt.beginOffset,
    highestPageOffsetInclusive: tx.offset,
    updates: [{ update: { Transaction: { value: tx } } }],
  });
}

it('reads a settled withdrawal from the delegated exercise', async () => {
  mockSettlementHistory(settled);
  await expect(withdrawalSettlementLedger.findSettlement(attempt)).resolves.toEqual({
    outcome: 'found',
    end: 13,
    result: {
      outcome: 'committed',
      updateId: 'settlement',
      stateCid: 'successor',
      requestResults: { [requestId]: settledRequest },
    },
  });
});

it.each([
  ['different minimum', { ...terms, minQuoteOut: '5.96' }],
  ['different request ID', { ...terms, requestId: 'other' }],
])('refuses a command with a %s even when its command ID matches', async (_label, changed) => {
  const requests = [{ ...item, request: { ...request, terms: changed } }];
  mockSettlementHistory(settled, { ...choiceArgument, batch: { ...batch, requests } });
  await expect(withdrawalSettlementLedger.findSettlement(attempt)).rejects.toThrow();
});

describe('settlement dry run of withdrawals', () => {
  it('settles a withdrawal and takes its payouts and LP amount out of the pool', () => {
    expect(dryRunWithdrawal(settlementPool, terms)).toEqual({
      outcome: 'settled',
      state: { ...settlementPool, baseReserve: '98', quoteReserve: '294', lpTokenSupply: '147' },
    });
  });

  it.each([
    ['more LP than circulates', { lpAmount: '140.000001' }, 'ExceedsSupply'],
    ['a base payout below its minimum', { minBaseOut: '2.000001' }, 'BelowMinPayout'],
    ['a quote payout below its minimum', { minQuoteOut: '6.000001' }, 'BelowMinPayout'],
    ['a payout that rounds to zero', { lpAmount: '0.000001', minBaseOut: '0', minQuoteOut: '0' }, 'BelowMinPayout'],
  ])('skips a withdrawal with %s', (_label, changed, reason) => {
    expect(dryRunWithdrawal(settlementPool, { ...terms, ...changed })).toEqual({ outcome: 'skipped', reason });
  });

  it('skips a withdrawal that the supply left by an earlier one no longer covers', () => {
    const live = { ...terms, settlementDeadline: createLaterDeadline(), minBaseOut: '0', minQuoteOut: '0' };
    const [earlier, later] = [
      { ...live, lpAmount: '100' },
      { ...live, lpAmount: '50' },
    ];
    const dryRun = createSettlementDryRun(settlementPool, (t: typeof live) => t.settlementDeadline, dryRunWithdrawal);
    expect(dryRun([earlier, later])).toEqual([{ request: later, reason: 'ExceedsSupply' }]);
  });

  it('reads the current pool state, skips expired withdrawals and returns those the pool would skip', async () => {
    mockDepositVenue();
    const live = { settlementDeadline: createLaterDeadline(), minBaseOut: '0', minQuoteOut: '0' };
    const lpAmount = (amount: string) => ({ input: { ...preparation.quote.input, lpAmount: amount } });
    const [request] = attempt.requests;
    if (!request) throw new Error('The attempt has no request');
    // Had the expired withdrawal settled, the next one would exceed the circulating supply.
    const requests = [
      toRequestWithQuote(request, { ...lpAmount('100'), settlementDeadline: createPastDeadline() }, 'expired'),
      toRequestWithQuote(request, { ...live, ...lpAmount('50') }, 'next'),
      toRequestWithQuote(request, { ...live, minBaseOut: '2.5' }, 'below-minimum'),
    ];
    expect((await withdrawalSettlementLedger.loadSettlementDryRun(attempt))(requests)).toEqual([
      { request: requests[0], reason: 'Expired' },
      { request: requests[2], reason: 'BelowMinPayout' },
    ]);
  });
});
