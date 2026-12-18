import { readFile } from 'node:fs/promises';
import { DecimalRangeError, toDepositTerms } from '@canton-dex/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SETTLE_DEPOSITS_CHOICE,
  depositSettlementLedger,
  dryRunDeposit,
} from '../../../src/deposits/settlement-ledger.js';
import { CANCEL_REQUEST_CHOICE } from '../../../src/settlements/settlement-ledger.js';
import { MAX_SETTLEMENT_ATTEMPT_SIZE } from '../../../src/liquidity-requests/store.js';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import * as canton from '../../../src/canton/ledger.js';
import * as venue from '../../../src/venue/pools.js';
import {
  allocations,
  createStoredDepositPreparation,
  depositPoolId,
  depositTerms,
  mockDepositReader,
  mockDepositVenue,
  settlementPool,
  stateCid,
} from '../../deposit-fixture.js';
import { createLaterDeadline, settledRequest, toRequestWithQuote } from '../../settlement-fixture.js';
import { createCantonError, createContract, createFakeLedger } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const { operatorLedger } = venue;
const { requestId } = depositTerms;
const { preparation, settlementId } = createStoredDepositPreparation(requestId, depositPoolId);
const settlementRequest = { preparation, settlementId, allocations };
const attempt: Parameters<typeof depositSettlementLedger.submitSettlement>[0] = {
  poolId: depositPoolId,
  commandId: 'settle-deposit',
  beginOffset: 10,
  operator: 'operator',
  requests: [settlementRequest],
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

function mockSettlementVenue(archivedEvents: { contractId: string; offset: number }[] = [], grantLookupError?: Error) {
  const { lookup } = mockDepositVenue();
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => {
      if (grantLookupError && body.contractId === item.accessCid) throw grantLookupError;
      const archivedEvent = archivedEvents.find(({ contractId }) => contractId === body.contractId);
      return archivedEvent
        ? { archived: { archivedEvent } }
        : { created: { createdEvent: createContract('registry:Token:Token', body.contractId, {}) } };
    },
  });
  lookup.mockImplementation(api.post);
  return vi.spyOn(operatorLedger, 'submit').mockResolvedValue({ commandId: attempt.commandId } as canton.Transaction);
}

it('submits the signed request under the active delegation with both reserve holdings and registry disclosures', async () => {
  const submit = mockSettlementVenue();
  await expect(depositSettlementLedger.submitSettlement(attempt)).resolves.toEqual({ outcome: 'submitted' });
  expect(submit).toHaveBeenCalledExactlyOnceWith(['operator'], ['dvv'], [{ ExerciseCommand: exercise }], {
    commandId: attempt.commandId,
    deduplicationOffset: attempt.beginOffset,
    disclosedContracts: expect.any(Array) as object,
  });
  expect(submit.mock.calls[0]?.[3]?.disclosedContracts?.map(({ contractId }) => contractId).sort()).toEqual(
    [depositPoolId, 'config', 'settlement-rules', 'rules', 'reserve-base', 'reserve-quote'].sort(),
  );
});

const outcome = {
  baseAmount: '2.0000000000',
  quoteAmount: '6.0000000000',
  baseRefund: '0.0000000000',
  quoteRefund: '0.0000000000',
  lpAmount: '3.0000000000',
};
const { settledAt: effectiveAt } = settledRequest;
const settled = { stateCid: 'successor', outcomes: [{ tag: 'Settled', value: { receiptCid: 'receipt', outcome } }] };
const skipped = { stateCid: batch.stateCid, outcomes: [{ tag: 'Skipped', value: { reason: 'BelowMinLpOut' } }] };

function mockSettlementHistory(exerciseResult: object, argument = choiceArgument) {
  mockDepositReader();
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(13);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
  const event = {
    ExercisedEvent: { ...exercise, actingParties: ['operator'], choiceArgument: argument, exerciseResult },
  };
  const tx = { commandId: attempt.commandId, offset: 13, updateId: 'settlement', effectiveAt, events: [event] };
  return vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: attempt.beginOffset,
    highestPageOffsetInclusive: tx.offset,
    updates: [{ update: { Transaction: { value: tx } } }],
  });
}

it.each([
  ['settled', settled, 'successor', settledRequest],
  ['skipped', skipped, batch.stateCid, { outcome: 'skipped', reason: 'BelowMinLpOut' }],
  [
    'skipped for a newer reason',
    { ...skipped, outcomes: [{ tag: 'Skipped', value: { reason: 'Later' } }] },
    batch.stateCid,
    { outcome: 'skipped', reason: 'Unknown' },
  ],
])('reads a %s deposit outcome from an exercise without created events', async (_label, result, stateCid, expected) => {
  const post = mockSettlementHistory(result);
  await expect(depositSettlementLedger.findSettlement(attempt)).resolves.toEqual({
    outcome: 'found',
    end: 13,
    result: { outcome: 'committed', updateId: 'settlement', stateCid, requestResults: { [requestId]: expected } },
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
  await expect(depositSettlementLedger.findSettlement(attempt)).rejects.toThrow();
});

it('caps an attempt at the pool contract’s maxSettlementBatchSize', async () => {
  const pool = await readFile(new URL('../../../../contracts/daml/Pool.daml', import.meta.url), 'utf8');
  expect(pool).toContain(`maxSettlementBatchSize = ${String(MAX_SETTLEMENT_ATTEMPT_SIZE)}\n`);
});

describe('an attempt of two deposits', () => {
  const second = createStoredDepositPreparation('deposit-2', depositPoolId);
  const secondAllocations = { baseAllocation: 'base-2', quoteAllocation: 'quote-2', lpAllocation: 'lp-2' };
  const secondTerms = toDepositTerms('deposit-2', second.preparation.quote);
  const secondItem = { ...item, request: { ...request, terms: secondTerms, ...secondAllocations } };
  const requests = [settlementRequest, { ...second, allocations: secondAllocations }];
  const pair = { ...attempt, requests };
  const mixed = { stateCid: 'successor', outcomes: [...skipped.outcomes, ...settled.outcomes] };
  const toChoiceArgument = (items: readonly (typeof item)[]) => ({
    ...choiceArgument,
    batch: { ...batch, requests: [...items] },
  });

  it('submits both deposits in arrival order in one exercise', async () => {
    const submit = mockSettlementVenue();
    await expect(depositSettlementLedger.submitSettlement(pair)).resolves.toEqual({ outcome: 'submitted' });
    const exercised = submit.mock.calls[0]?.[2][0];
    expect(exercised).toMatchObject({ ExerciseCommand: { choiceArgument: toChoiceArgument([item, secondItem]) } });
  });

  it('reads the outcome of each deposit by its request ID', async () => {
    mockSettlementHistory(mixed, toChoiceArgument([item, secondItem]));
    await expect(depositSettlementLedger.findSettlement(pair)).resolves.toMatchObject({
      outcome: 'found',
      result: {
        outcome: 'committed',
        stateCid: 'successor',
        requestResults: {
          [requestId]: { outcome: 'skipped', reason: 'BelowMinLpOut' },
          'deposit-2': settledRequest,
        },
      },
    });
  });

  it.each([
    ['its deposits in another order', toChoiceArgument([secondItem, item]), mixed],
    ['one deposit missing', toChoiceArgument([item]), skipped],
    [
      'a pool state kept although a deposit settled',
      toChoiceArgument([item, secondItem]),
      { ...mixed, stateCid: batch.stateCid },
    ],
    [
      'a pool state replaced although every deposit was skipped',
      toChoiceArgument([item, secondItem]),
      { stateCid: 'successor', outcomes: [...skipped.outcomes, ...skipped.outcomes] },
    ],
  ])('refuses a committed command with %s', async (_label, argument, result) => {
    mockSettlementHistory(result, argument);
    await expect(depositSettlementLedger.findSettlement(pair)).rejects.toThrow();
  });

  it('rejects only the deposit whose grant ended and leaves the other one out', async () => {
    const contractId = 'ended-grant';
    const ended = {
      ...second,
      preparation: { ...second.preparation, command: { ...preparation.command, grantContractId: contractId } },
    };
    const submit = mockSettlementVenue([{ contractId, offset: 14 }]);
    submit.mockRejectedValue(new Error('Lost response'));
    const result = await depositSettlementLedger.submitSettlement({
      ...attempt,
      requests: [settlementRequest, { ...ended, allocations: secondAllocations }],
    });
    expect(result).toEqual({
      outcome: 'rejected',
      ledgerOffset: 14,
      result: {
        outcome: 'rejected',
        ledgerOffset: 14,
        requestResults: { 'deposit-2': { outcome: 'grant-archived', contractId, ledgerOffset: 14 } },
      },
    });
  });
});

it.each([
  ['no requests', { ...choiceArgument, batch: { ...batch, requests: [] } }, settled],
  ['two requests', { ...choiceArgument, batch: { ...batch, requests: [item, item] } }, settled],
  ['two outcomes', choiceArgument, { ...settled, outcomes: [...settled.outcomes, ...skipped.outcomes] }],
])('rejects a settlement history entry with %s', async (_label, argument, result) => {
  mockSettlementHistory(result, argument);
  await expect(depositSettlementLedger.findSettlement(attempt)).rejects.toThrow();
});

it('reports the original grant archive and its ledger offset after a lost response', async () => {
  const contractId = item.accessCid;
  const submit = mockSettlementVenue([{ contractId, offset: 14 }]);
  submit.mockRejectedValue(new Error('Lost response'));
  await expect(depositSettlementLedger.submitSettlement(attempt)).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 14,
    result: {
      outcome: 'rejected',
      ledgerOffset: 14,
      requestResults: { [requestId]: { outcome: 'grant-archived', contractId, ledgerOffset: 14 } },
    },
  });
});

it('preserves the submit error when it finds no visible archive', async () => {
  const submit = mockSettlementVenue();
  const rejection = new Error('Submit failed');
  submit.mockRejectedValue(rejection);
  await expect(depositSettlementLedger.submitSettlement(attempt)).rejects.toBe(rejection);
});

it('keeps the submit error and the lookup error when the grant lookup fails too', async () => {
  const lookupError = new Error('Lookup failed');
  const submitError = new Error('Submit failed');
  mockSettlementVenue([], lookupError).mockRejectedValue(submitError);
  await expect(depositSettlementLedger.submitSettlement(attempt)).rejects.toMatchObject({
    errors: [submitError, lookupError],
  });
});

describe('an archived allocation', () => {
  const contractId = allocations.lpAllocation;
  const rejection = new Error('Submit failed');
  const margin = canton.HTTP_DEADLINE_MS + ledgerTimeToleranceMs;
  const rejected = (requestResults: object) => ({
    outcome: 'rejected',
    ledgerOffset: 14,
    result: { outcome: 'rejected', ledgerOffset: 14, requestResults },
  });
  afterEach(() => vi.useRealTimers());

  function submitBeforeDeadline(ms: number, requests = attempt.requests) {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(depositTerms.settlementDeadline) - ms });
    return depositSettlementLedger.submitSettlement({ ...attempt, requests });
  }

  it('rejects its deposit while every submission had to read the allocation', async () => {
    mockSettlementVenue([{ contractId, offset: 14 }]).mockRejectedValue(rejection);
    await expect(submitBeforeDeadline(margin + 1)).resolves.toEqual(
      rejected({ [requestId]: { outcome: 'allocation-archived', contractId, ledgerOffset: 14 } }),
    );
  });

  it('preserves the submit error once a submission may skip the deposit as expired', async () => {
    mockSettlementVenue([{ contractId, offset: 14 }]).mockRejectedValue(rejection);
    await expect(submitBeforeDeadline(margin)).rejects.toBe(rejection);
  });

  it('rejects only the deposit whose allocation was archived and leaves the other one out', async () => {
    const second = createStoredDepositPreparation('deposit-2', depositPoolId);
    const archived = 'lp-2';
    const secondAllocations = { baseAllocation: 'base-2', quoteAllocation: 'quote-2', lpAllocation: archived };
    mockSettlementVenue([{ contractId: archived, offset: 14 }]).mockRejectedValue(rejection);
    const requests = [settlementRequest, { ...second, allocations: secondAllocations }];
    await expect(submitBeforeDeadline(margin + 1, requests)).resolves.toEqual(
      rejected({ 'deposit-2': { outcome: 'allocation-archived', contractId: archived, ledgerOffset: 14 } }),
    );
  });

  it('takes an allocation it cannot look up as no evidence', async () => {
    mockSettlementVenue().mockRejectedValue(rejection);
    vi.spyOn(canton, 'findArchivedContractOffset').mockImplementation((_api, id) => {
      if (id === allocations.baseAllocation) return Promise.reject(new Error('Lookup failed'));
      return Promise.resolve(id === contractId ? 14 : undefined);
    });
    await expect(submitBeforeDeadline(margin + 1)).resolves.toEqual(
      rejected({ [requestId]: { outcome: 'allocation-archived', contractId, ledgerOffset: 14 } }),
    );
  });
});

function mockGrantSnapshot({
  lookupError = createCantonError({ code: 'CONTRACT_EVENTS_NOT_FOUND' }),
  offset = 14,
  absent = true,
} = {}) {
  const submit = mockSettlementVenue([], lookupError);
  submit.mockRejectedValue(new Error('Submit failed'));
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(offset);
  return vi.spyOn(canton, 'isContractAbsentAtOffset').mockResolvedValue(absent);
}

it('reports the original grant inactive at the offset of its absence', async () => {
  const snapshot = mockGrantSnapshot();
  await expect(depositSettlementLedger.submitSettlement(attempt)).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 14,
    result: {
      outcome: 'rejected',
      ledgerOffset: 14,
      requestResults: { [requestId]: { outcome: 'grant-inactive', contractId: item.accessCid, ledgerOffset: 14 } },
    },
  });
  expect(snapshot).toHaveBeenCalledExactlyOnceWith(
    operatorLedger.api,
    'dvv',
    item.accessCid,
    14,
    venueTemplates.access.query,
  );
});

it('checks all visible templates when the recorded grant belongs to an older package', async () => {
  const snapshot = mockGrantSnapshot({ absent: false });
  const command = { ...preparation.command, grantTemplateId: 'different:Pool:PoolAccess' };
  const requests = [{ ...settlementRequest, preparation: { ...preparation, command } }];
  await expect(depositSettlementLedger.submitSettlement({ ...attempt, requests })).rejects.toThrow('Submit failed');
  expect(snapshot).toHaveBeenCalledExactlyOnceWith(operatorLedger.api, 'dvv', item.accessCid, 14, undefined);
});

it.each([
  ['a 404 without the Canton error code', { lookupError: createCantonError({ status: 404 }) }, 0],
  ['a snapshot behind the attempt', { offset: attempt.beginOffset - 1 }, 0],
  ['the original grant still active', { absent: false }, 1],
] as const)('keeps the attempt open after %s', async (_label, options, reads) => {
  const snapshot = mockGrantSnapshot(options);
  await expect(depositSettlementLedger.submitSettlement(attempt)).rejects.toThrow();
  expect(snapshot.mock.calls).toHaveLength(reads);
});

it('keeps the attempt open when the snapshot cannot be read', async () => {
  const snapshot = mockGrantSnapshot();
  snapshot.mockRejectedValue(createCantonError({ code: 'PERMISSION_DENIED' }));
  await expect(depositSettlementLedger.submitSettlement(attempt)).rejects.toThrow();
  expect(snapshot).toHaveBeenCalledOnce();
});

describe('returning request funds', () => {
  const { baseAllocation, quoteAllocation, lpAllocation } = allocations;

  it('cancels the allocations that are still active with the reason', async () => {
    const submit = mockSettlementVenue([{ contractId: baseAllocation, offset: 14 }]);
    await depositSettlementLedger.returnRequestFunds(depositPoolId, settlementRequest, 'Limit');
    const cancel = {
      venueOperator: 'operator',
      settlementId,
      allocationCids: [quoteAllocation, lpAllocation],
      reason: 'Limit',
      cancelArgs: { context: { values: {} }, meta: { values: {} } },
    };
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      ['operator'],
      ['dvv'],
      [
        {
          ExerciseCommand: {
            templateId: venueTemplates.delegation.id,
            contractId: 'delegation',
            choice: CANCEL_REQUEST_CHOICE,
            choiceArgument: { poolCid: depositPoolId, cancel },
          },
        },
      ],
      { disclosedContracts: expect.any(Array) as object },
    );
  });

  it('submits nothing once no allocation is active', async () => {
    const submit = mockSettlementVenue(
      [baseAllocation, quoteAllocation, lpAllocation].map((contractId) => ({ contractId, offset: 14 })),
    );
    await depositSettlementLedger.returnRequestFunds(depositPoolId, settlementRequest, 'Deadline');
    expect(submit).not.toHaveBeenCalled();
  });
});

describe('settlement dry run of deposits', () => {
  it('settles a deposit and adds what it pays and mints to the pool', () => {
    expect(dryRunDeposit(settlementPool, depositTerms)).toEqual({
      outcome: 'settled',
      state: { ...settlementPool, baseReserve: '102', quoteReserve: '306', lpTokenSupply: '153' },
    });
  });

  it.each([
    ['fewer shares than its minimum', settlementPool, { minLpOut: '3.0000000001' }, 'BelowMinLpOut'],
    [
      'a price above its band',
      { ...settlementPool, quoteReserve: '302' },
      { minLpOut: '0.0000000001' },
      'RatioOutOfBand',
    ],
    [
      'a price below its band',
      { ...settlementPool, quoteReserve: '298' },
      { minLpOut: '0.0000000001' },
      'RatioOutOfBand',
    ],
  ])('skips a deposit with %s', (_label, pool, terms, reason) => {
    expect(dryRunDeposit(pool, { ...depositTerms, ...terms })).toEqual({ outcome: 'skipped', reason });
  });

  it.each([
    ['the share count of its larger budget', { maxBaseAmount: `9${'0'.repeat(27)}` }],
    ['the lower limit of its band', { minRatio: `1${'0'.repeat(27)}` }],
    ['the upper limit of its band', { maxRatio: `1${'0'.repeat(27)}` }],
    ['a reserve', { maxBaseAmount: `4${'0'.repeat(27)}`, maxQuoteAmount: '9'.repeat(28) }],
  ])('refuses a deposit that takes %s above the largest Decimal, where the pool aborts', (_label, terms) => {
    expect(() => dryRunDeposit(settlementPool, { ...depositTerms, ...terms })).toThrow(DecimalRangeError);
  });

  it('reads the current pool state and returns the deposits the pool would skip', async () => {
    mockDepositVenue();
    const settlementDeadline = createLaterDeadline();
    const requests = [
      toRequestWithQuote(settlementRequest, { settlementDeadline }, 'settled'),
      toRequestWithQuote(settlementRequest, { settlementDeadline, minLpOut: '3.0000000001' }, 'skipped'),
    ];
    expect((await depositSettlementLedger.loadSettlementDryRun(attempt))(requests)).toEqual([
      { request: requests[1], reason: 'BelowMinLpOut' },
    ]);
  });
});
