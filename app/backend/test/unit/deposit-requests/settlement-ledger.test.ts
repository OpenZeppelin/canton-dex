import { afterEach, expect, it, vi } from 'vitest';
import { SETTLE_DEPOSITS_CHOICE, settlementLedger } from '../../../src/deposit-requests/settlement-ledger.js';
import * as canton from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import {
  allocations,
  createStoredDepositPreparation,
  depositPoolId,
  depositTerms,
  mockDepositReader,
  mockDepositVenue,
  stateCid,
} from '../../deposit-fixture.js';
import { createCantonError, createContract, createFakeLedger } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const { operatorLedger } = venue;
const { preparation, settlementId } = createStoredDepositPreparation(depositTerms.requestId, depositPoolId);
const attempt: Parameters<typeof settlementLedger.submitSettlement>[0] = {
  poolId: depositPoolId,
  commandId: 'settle-deposit',
  beginOffset: 10,
  operator: 'operator',
  requests: [{ preparation, settlementId, allocations }],
};

const request = { trader: 'trader', terms: depositTerms, ...allocations };
const extraArgs = { context: { values: {} }, meta: { values: {} } };
const assetArgs = { allocation: extraArgs, settlement: extraArgs };
const item = { accessCid: 'grant', request, tokenArgs: { base: assetArgs, quote: assetArgs, lp: assetArgs } };
const batch = {
  venueOperator: 'operator',
  configCid: 'config',
  stateCid,
  requests: [item],
  meta: { values: {} },
};
const choiceArgument = { poolCid: depositPoolId, batch };
const exercise = {
  templateId: venueTemplates.delegation.id,
  contractId: 'delegation',
  choice: SETTLE_DEPOSITS_CHOICE,
  choiceArgument,
};
afterEach(() => vi.restoreAllMocks());

function mockSettlementVenue(archivedEvent?: { contractId: string; offset: number }, grantLookupError?: Error) {
  const { lookup } = mockDepositVenue();
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => {
      if (grantLookupError && body.contractId === item.accessCid) throw grantLookupError;
      return archivedEvent?.contractId === body.contractId
        ? { archived: { archivedEvent } }
        : { created: { createdEvent: createContract('registry:Token:Token', body.contractId, {}) } };
    },
  });
  lookup.mockImplementation(api.post);
  return vi.spyOn(operatorLedger, 'submit').mockResolvedValue({ commandId: attempt.commandId } as canton.Transaction);
}

it('submits the signed request under the active delegation with both reserve holdings and registry disclosures', async () => {
  const submit = mockSettlementVenue();
  await expect(settlementLedger.submitSettlement(attempt)).resolves.toEqual({ outcome: 'submitted' });
  expect(submit).toHaveBeenCalledExactlyOnceWith(['operator'], ['dvv'], [{ ExerciseCommand: exercise }], {
    commandId: attempt.commandId,
    deduplicationOffset: attempt.beginOffset,
    disclosedContracts: expect.any(Array) as object,
  });
  expect(submit.mock.calls[0]?.[3]?.disclosedContracts?.map(({ contractId }) => contractId).sort()).toEqual(
    [depositPoolId, 'config', 'settlement-rules', 'rules', 'reserve-base', 'reserve-quote'].sort(),
  );
});

const outcome = { baseAmount: '2', quoteAmount: '6', baseRefund: '0', quoteRefund: '0', lpAmount: '3' };
const settled = { stateCid: 'successor', outcomes: [{ tag: 'Settled', value: { receiptCid: 'receipt', outcome } }] };
const skipped = { stateCid: batch.stateCid, outcomes: [{ tag: 'Skipped', value: { reason: 'BelowMinLpOut' } }] };

function mockSettlementHistory(exerciseResult: object, argument = choiceArgument) {
  mockDepositReader();
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(13);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
  const event = {
    ExercisedEvent: { ...exercise, actingParties: ['operator'], choiceArgument: argument, exerciseResult },
  };
  const tx = { commandId: attempt.commandId, offset: 13, updateId: 'settlement', events: [event] };
  return vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: attempt.beginOffset,
    highestPageOffsetInclusive: tx.offset,
    updates: [{ update: { Transaction: { value: tx } } }],
  });
}

it.each([
  ['settled', settled, { outcome: 'settled', receiptCid: 'receipt', stateCid: 'successor' }],
  ['skipped', skipped, { outcome: 'skipped', reason: 'BelowMinLpOut' }],
])('reads a %s deposit outcome from an exercise without created events', async (_label, result, expected) => {
  const post = mockSettlementHistory(result);
  await expect(settlementLedger.findSettlement(attempt)).resolves.toEqual({
    outcome: 'found',
    end: 13,
    result: { updateId: 'settlement', ...expected },
  });
  const cumulative = [
    { identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.delegation.query } } } },
  ];
  const eventFormat = { filtersByParty: { operator: { cumulative } } };
  const includeTransactions = { transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS', eventFormat };
  expect(post.mock.lastCall).toMatchObject([
    '/v2/updates/get-updates-page',
    { body: { updateFormat: { includeTransactions } } },
  ]);
});

it.each([
  ['request ID', { ...request, terms: { ...request.terms, requestId: 'other' } }],
  ['allocation', { ...request, lpAllocation: 'other' }],
])('refuses a command with a different %s even when its command ID matches', async (_label, changed) => {
  mockSettlementHistory(settled, { ...choiceArgument, batch: { ...batch, requests: [{ ...item, request: changed }] } });
  await expect(settlementLedger.findSettlement(attempt)).rejects.toThrow();
});

it.each([
  ['no requests', { ...choiceArgument, batch: { ...batch, requests: [] } }, settled],
  ['two requests', { ...choiceArgument, batch: { ...batch, requests: [item, item] } }, settled],
  ['two outcomes', choiceArgument, { ...settled, outcomes: [...settled.outcomes, ...skipped.outcomes] }],
])('rejects a settlement history entry with %s', async (_label, argument, result) => {
  mockSettlementHistory(result, argument);
  await expect(settlementLedger.findSettlement(attempt)).rejects.toThrow();
});

it('reports the original grant archive and its ledger offset after a lost response', async () => {
  const contractId = item.accessCid;
  const submit = mockSettlementVenue({ contractId, offset: 14 });
  submit.mockRejectedValue(new Error('Lost response'));
  await expect(settlementLedger.submitSettlement(attempt)).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 14,
    result: { outcome: 'grant-archived', contractId, ledgerOffset: 14 },
  });
});

it.each([
  ['no visible archive', undefined],
  ['an archived allocation', { contractId: allocations.lpAllocation, offset: 14 }],
])('preserves the submit error when it finds %s', async (_label, archivedEvent) => {
  const submit = mockSettlementVenue(archivedEvent);
  const rejection = new Error('Submit failed');
  submit.mockRejectedValue(rejection);
  await expect(settlementLedger.submitSettlement(attempt)).rejects.toBe(rejection);
});

function mockGrantSnapshot({
  lookupError = createCantonError({ code: 'CONTRACT_EVENTS_NOT_FOUND' }),
  sync = 'sync',
  offset = 14,
  absent = true,
} = {}) {
  const submit = mockSettlementVenue(undefined, lookupError);
  submit.mockRejectedValue(new Error('Submit failed'));
  const synchronizer = vi.spyOn(venue, 'loadVenueSynchronizer').mockResolvedValue(sync);
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(offset);
  const snapshot = vi.spyOn(canton, 'isContractAbsentAtOffset').mockResolvedValue(absent);
  return { synchronizer, snapshot };
}

it('reports the original grant inactive at the offset of its absence', async () => {
  const { synchronizer, snapshot } = mockGrantSnapshot();
  await expect(settlementLedger.submitSettlement(attempt)).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 14,
    result: { outcome: 'grant-inactive', contractId: item.accessCid, ledgerOffset: 14 },
  });
  expect(synchronizer).toHaveBeenCalledExactlyOnceWith('dvv');
  expect(snapshot).toHaveBeenCalledExactlyOnceWith(
    operatorLedger.api,
    'dvv',
    item.accessCid,
    14,
    venueTemplates.access.query,
  );
});

it('checks all visible templates when the recorded grant belongs to an older package', async () => {
  const { snapshot } = mockGrantSnapshot({ absent: false });
  const command = { ...preparation.command, grantTemplateId: 'different:Pool:PoolAccess' };
  const request = { ...attempt.requests[0], preparation: { ...preparation, command } };
  await expect(settlementLedger.submitSettlement({ ...attempt, requests: [request] })).rejects.toThrow('Submit failed');
  expect(snapshot).toHaveBeenCalledExactlyOnceWith(operatorLedger.api, 'dvv', item.accessCid, 14, undefined);
});

it.each([
  ['a 404 without the Canton error code', { lookupError: createCantonError({ status: 404 }) }, 0],
  ['a different synchronizer', { sync: 'other' }, 0],
  ['a snapshot behind the attempt', { offset: attempt.beginOffset - 1 }, 0],
  ['the original grant still active', { absent: false }, 1],
] as const)('keeps the attempt open after %s', async (_label, options, reads) => {
  const { snapshot } = mockGrantSnapshot(options);
  await expect(settlementLedger.submitSettlement(attempt)).rejects.toThrow();
  expect(snapshot.mock.calls).toHaveLength(reads);
});

it('keeps the attempt open when the snapshot cannot be read', async () => {
  const { snapshot } = mockGrantSnapshot();
  snapshot.mockRejectedValue(createCantonError({ code: 'PERMISSION_DENIED' }));
  await expect(settlementLedger.submitSettlement(attempt)).rejects.toThrow();
  expect(snapshot).toHaveBeenCalledOnce();
});
