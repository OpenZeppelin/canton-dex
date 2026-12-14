import { toWithdrawalTerms } from '@canton-dex/shared';
import { afterEach, expect, it, vi } from 'vitest';
import type * as canton from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import { SETTLE_WITHDRAWALS_CHOICE, withdrawalSettlementLedger } from '../../../src/withdrawals/settlement-ledger.js';
import { allocations, depositPoolId, mockDepositReader, mockDepositVenue, stateCid } from '../../deposit-fixture.js';
import { createStoredWithdrawalPreparation, createWithdrawalQuote } from '../../withdrawal-fixture.js';
import { createContract, createFakeLedger } from '../../ledger-fixture.js';
import { settledRequest } from '../../settlement-fixture.js';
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
