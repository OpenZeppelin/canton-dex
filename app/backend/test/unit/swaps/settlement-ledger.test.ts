import { EMPTY_EXTRA_ARGS, toSwapSettlementId, type SwapDirection } from '@canton-dex/shared';
import { afterEach, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Transaction } from '../../../src/canton/ledger.js';
import { CANCEL_REQUEST_CHOICE, findGrantRejection } from '../../../src/settlements/settlement-ledger.js';
import {
  SETTLE_SWAPS_CHOICE,
  swapSettlementLedger,
  type SwapSettlementRequest,
} from '../../../src/swaps/settlement-ledger.js';
import { operatorLedger } from '../../../src/venue/pools.js';
import { depositPoolId, mockDepositReader, mockDepositVenue, stateCid } from '../../deposit-fixture.js';
import { createCantonError, createContract, createFakeLedger } from '../../ledger-fixture.js';
import { createLaterDeadline } from '../../settlement-fixture.js';
import { createSwapTerms } from '../../swap-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const terms = createSwapTerms({ requestId: 'swap-request' });
const request: SwapSettlementRequest = {
  poolId: depositPoolId,
  partyId: 'trader',
  grantCid: 'access',
  inputAllocation: 'input',
  outputAllocation: 'output',
  swapId: toSwapSettlementId(terms),
  terms,
  cancelReason: null,
};
const attempt = {
  poolId: depositPoolId,
  operator: 'operator',
  commandId: 'settle-swap',
  beginOffset: 10,
  requests: [request],
};
const { inputAllocation, outputAllocation } = request;
const secondPair = { inputAllocation: 'input-2', outputAllocation: 'output-2' };
const second = { ...request, ...secondPair };
const args = EMPTY_EXTRA_ARGS;
const assetArgs = { allocation: args, settlement: args };
const item = {
  accessCid: request.grantCid,
  request: { trader: request.partyId, inputAllocation, outputAllocation, terms },
  amountOut: '5.86505',
  tokenArgs: { input: assetArgs, output: assetArgs },
};
const secondItem = { ...item, request: { ...item.request, ...secondPair } };
const batch = {
  venueOperator: attempt.operator,
  configCid: 'config',
  stateCid,
  requests: [item],
  meta: { values: {} },
};
const cancel = {
  venueOperator: attempt.operator,
  settlementId: request.swapId,
  allocationCids: [inputAllocation, outputAllocation],
  reason: 'Access',
  cancelArgs: args,
};
const cancellation = { ...attempt, requests: [{ ...request, cancelReason: 'Access' as const }] };

afterEach(() => vi.restoreAllMocks());

function mockLedger(archived?: string, grantLookupError?: Error) {
  const { lookup } = mockDepositVenue();
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => {
      const { contractId } = body;
      if (grantLookupError && contractId === request.grantCid) throw grantLookupError;
      return contractId === archived
        ? { archived: { archivedEvent: { contractId, offset: 12 } } }
        : { created: { createdEvent: createContract('registry:Rules:Rules', contractId, {}) } };
    },
  });
  lookup.mockImplementation(api.post);
  return vi.spyOn(operatorLedger, 'submit').mockResolvedValue({ commandId: attempt.commandId } as Transaction);
}

it('checks each replacement against the same pool price until one meets its signed minimum', async () => {
  mockDepositVenue();
  const listContracts = vi.spyOn(operatorLedger, 'listContracts');
  const settlementDeadline = createLaterDeadline();
  const below = { ...request, terms: createSwapTerms({ settlementDeadline, minOut: '6' }) };
  const overflow = { ...request, terms: createSwapTerms({ settlementDeadline, amountIn: '9'.repeat(28) }) };
  const exact = { ...request, terms: createSwapTerms({ settlementDeadline, minOut: item.amountOut }) };
  const dryRun = await swapSettlementLedger.loadSettlementDryRun({ ...attempt, requests: [below] });

  expect(dryRun([below])).toEqual([{ request: below, reason: 'BelowMinOut' }]);
  expect(dryRun([overflow])).toEqual([{ request: overflow, reason: 'OutputNotPositive' }]);
  expect(dryRun([exact])).toEqual([]);
  expect(listContracts).toHaveBeenCalledOnce();
});

it.each([
  ['BaseToQuote swap priced against current reserves', { direction: 'BaseToQuote' }, '5.86505'],
  ['QuoteToBase swap priced against current reserves', { direction: 'QuoteToBase' }, '0.660278'],
  // The pool skips a zero output before the sum of reserve and input, on which it would abort.
  ['swap that takes a reserve above the largest Decimal with a zero output', { amountIn: '9'.repeat(28) }, '0'],
] as const)('submits one %s', async (_label, changes, amountOut) => {
  const submit = mockLedger();
  const signed = { ...terms, ...changes };
  const revised = { ...request, terms: signed, swapId: toSwapSettlementId(signed) };
  await expect(swapSettlementLedger.submitSettlement({ ...attempt, requests: [revised] })).resolves.toEqual({
    outcome: 'submitted',
  });
  const args = { ...batch, requests: [{ ...item, amountOut, request: { ...item.request, terms: signed } }] };
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    ['operator'],
    ['dvv'],
    [
      {
        ExerciseCommand: {
          templateId: venueTemplates.delegation.id,
          contractId: 'delegation',
          choice: SETTLE_SWAPS_CHOICE,
          choiceArgument: { poolCid: depositPoolId, batch: args },
        },
      },
    ],
    {
      commandId: attempt.commandId,
      deduplicationOffset: attempt.beginOffset,
      disclosedContracts: expect.any(Array) as object,
    },
  );
});

it('prices swaps in order across refills, moving reserves only for swaps that settle', async () => {
  const submit = mockLedger();
  const settlementDeadline = createLaterDeadline();
  const swap = (minOut: string, direction: SwapDirection = 'BaseToQuote') => {
    const terms = createSwapTerms({ amountIn: '10', minOut, direction, settlementDeadline });
    return {
      ...request,
      terms,
      swapId: toSwapSettlementId(terms),
      inputAllocation: 'in-' + minOut,
      outputAllocation: 'out-' + minOut,
    };
  };
  const first = swap('27');
  const below = swap('25');
  const next = swap('22');
  const reverse = swap('4', 'QuoteToBase');
  const last = swap('20');
  const requests = [first, below, request, next, reverse, last];
  const dryRun = await swapSettlementLedger.loadSettlementDryRun({ ...attempt, requests });
  expect(dryRun([first, below, request])).toEqual([
    { request: below, reason: 'BelowMinOut' },
    { request, reason: 'Expired' },
  ]);
  expect(dryRun([next, reverse, last])).toEqual([]);

  await swapSettlementLedger.submitSettlement({ ...attempt, requests });
  const outputs = ['27.198326', '22.67094', '4.857104', '22.67094', '4.599756', '20.686754'];
  const expected = outputs.map((amountOut) => ({ amountOut }));
  expect(submit.mock.lastCall?.[2]).toMatchObject([
    { ExerciseCommand: { choice: SETTLE_SWAPS_CHOICE, choiceArgument: { batch: { requests: expected } } } },
  ]);
});

it('keeps cancellation separate from settlement', async () => {
  await expect(
    swapSettlementLedger.submitSettlement({ ...attempt, requests: [second, ...cancellation.requests] }),
  ).rejects.toThrow('one swap to cancel');
});

it('submits both allocations under the recorded cancellation command', async () => {
  const submit = mockLedger();
  expect((await swapSettlementLedger.loadSettlementDryRun(cancellation))(cancellation.requests)).toEqual([]);
  await expect(swapSettlementLedger.submitSettlement(cancellation)).resolves.toEqual({ outcome: 'submitted' });
  expect(submit.mock.lastCall?.[2]).toMatchObject([
    { ExerciseCommand: { choice: CANCEL_REQUEST_CHOICE, choiceArgument: { poolCid: depositPoolId, cancel } } },
  ]);
  expect(submit.mock.lastCall?.[3]).toMatchObject({
    commandId: attempt.commandId,
    deduplicationOffset: attempt.beginOffset,
  });
});

it('reports ledger evidence when an owner withdrew one leg before cancellation', async () => {
  mockLedger(outputAllocation).mockRejectedValue(new Error('Lost response'));
  await expect(swapSettlementLedger.submitSettlement(cancellation)).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 12,
    result: {
      outcome: 'rejected',
      requestResults: {
        [inputAllocation]: { outcome: 'allocation-inactive', contractId: outputAllocation, ledgerOffset: 12 },
      },
    },
  });
});

it('checks each grant once and reports only proven rejections through the last evidence offset', async () => {
  mockLedger().mockRejectedValue(new Error('Lost response'));
  const active = { ...request, grantCid: 'active', inputAllocation: 'input-3', outputAllocation: 'output-3' };
  const withdrawn = {
    ...active,
    terms: createSwapTerms({ settlementDeadline: createLaterDeadline() }),
    inputAllocation: 'input-4',
    outputAllocation: 'output-4',
  };
  const offsets = new Map([
    [request.grantCid, 12],
    [withdrawn.outputAllocation, 15],
  ]);
  const lookup = vi
    .spyOn(canton, 'findArchivedContractOffset')
    .mockImplementation((_, id) => Promise.resolve(offsets.get(id)));
  const grant = { outcome: 'grant-archived', contractId: request.grantCid, ledgerOffset: 12 };
  const allocation = { outcome: 'allocation-inactive', contractId: withdrawn.outputAllocation, ledgerOffset: 15 };
  const requestResults = {
    [inputAllocation]: grant,
    [second.inputAllocation]: grant,
    [withdrawn.inputAllocation]: allocation,
  };
  const requests = [request, second, active, withdrawn];
  await expect(swapSettlementLedger.submitSettlement({ ...attempt, requests })).resolves.toEqual({
    outcome: 'rejected',
    ledgerOffset: 15,
    result: { outcome: 'rejected', requestResults },
  });
  expect(lookup.mock.calls.map(([, id]) => id)).toEqual([
    request.grantCid,
    active.grantCid,
    withdrawn.inputAllocation,
    withdrawn.outputAllocation,
  ]);
});

it('keeps an uncertain settlement open when an expired swap could have skipped its inactive allocation', async () => {
  const error = new Error('Lost response');
  mockLedger(inputAllocation).mockRejectedValue(error);
  await expect(swapSettlementLedger.submitSettlement(attempt)).rejects.toBe(error);
});

it('keeps the submit error and the lookup error when the grant lookup fails too', async () => {
  const lookupError = new Error('Lookup failed');
  const submitError = new Error('Submit failed');
  mockLedger(undefined, lookupError).mockRejectedValue(submitError);
  await expect(swapSettlementLedger.submitSettlement(attempt)).rejects.toMatchObject({
    errors: [submitError, lookupError],
  });
});

it('checks grant absence at a snapshot that covers the settlement checkpoint', async () => {
  mockDepositReader();
  vi.spyOn(operatorLedger.api, 'post').mockRejectedValue(createCantonError({ code: 'CONTRACT_EVENTS_NOT_FOUND' }));
  const end = vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(attempt.beginOffset - 1);
  const absent = vi.spyOn(canton, 'isContractAbsentAtOffset').mockResolvedValue(true);
  const check = () => findGrantRejection('dvv', attempt.beginOffset, request.grantCid);

  await expect(check()).resolves.toBeUndefined();
  expect(absent).not.toHaveBeenCalled();

  end.mockResolvedValueOnce(attempt.beginOffset + 1);
  await expect(check()).resolves.toEqual({
    outcome: 'grant-inactive',
    contractId: request.grantCid,
    ledgerOffset: attempt.beginOffset + 1,
  });
  expect(absent).toHaveBeenCalledExactlyOnceWith(
    operatorLedger.api,
    'dvv',
    request.grantCid,
    attempt.beginOffset + 1,
    venueTemplates.access.query,
  );
});

function mockHistory(choice: string, choiceArgument: object, exerciseResult: object) {
  mockDepositReader();
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(11);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 0 });
  const event = {
    choice,
    choiceArgument,
    exerciseResult,
    templateId: venueTemplates.delegation.id,
    actingParties: [attempt.operator],
  };
  const transaction = {
    offset: 11,
    commandId: attempt.commandId,
    updateId: 'update',
    events: [{ ExercisedEvent: event }],
  };
  vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: 10,
    highestPageOffsetInclusive: 11,
    updates: [{ update: { Transaction: { value: transaction } } }],
  });
}

const settled = { tag: 'Settled', value: { receiptCid: 'receipt', outcome: '5.865050' } };
const skipped = { tag: 'Skipped', value: { reason: 'BelowMinOut' } };
const pair = { ...attempt, requests: [request, second] };
const items = [item, secondItem];
const paid = {
  outcome: 'settled',
  stateCid: 'successor',
  receiptCid: 'receipt',
  amountOut: item.amountOut,
  updateId: 'update',
};
const missed = { outcome: 'skipped', stateCid, configCid: 'config', reason: 'BelowMinOut', updateId: 'update' };

it.each([
  ['settled swap', attempt, batch, { stateCid: 'successor', outcomes: [settled] }, { [inputAllocation]: paid }],
  ['skipped swap', attempt, batch, { stateCid, outcomes: [skipped] }, { [inputAllocation]: missed }],
  [
    'skip followed by a fill with identical terms on distinct allocations',
    pair,
    { ...batch, requests: items },
    { stateCid: 'successor', outcomes: [skipped, settled] },
    { [inputAllocation]: missed, [second.inputAllocation]: paid },
  ],
  [
    'fill followed by a skip at the successor price',
    pair,
    { ...batch, requests: items },
    { stateCid: 'successor', outcomes: [settled, skipped] },
    { [inputAllocation]: paid, [second.inputAllocation]: { ...missed, stateCid: 'successor' } },
  ],
] as const)('reconciles a %s', async (_label, attempt, batch, result, requestResults) => {
  mockHistory(SETTLE_SWAPS_CHOICE, { poolCid: depositPoolId, batch }, result);
  await expect(swapSettlementLedger.findSettlement(attempt)).resolves.toEqual({
    outcome: 'found',
    end: 11,
    result: { outcome: 'committed', requestResults },
  });
});

it.each([
  ['reordered requests', items.toReversed(), [skipped, settled], 'successor'],
  ['a missing outcome', items, [settled], 'successor'],
  ['a new state after only skips', items, [skipped, skipped], 'successor'],
  ['an unchanged state after settlement', items, [skipped, settled], stateCid],
  [
    'a payout different from the attached amount',
    items,
    [skipped, { ...settled, value: { ...settled.value, outcome: '2' } }],
    'successor',
  ],
] as const)('rejects %s', async (_label, requests, outcomes, stateCid) => {
  mockHistory(SETTLE_SWAPS_CHOICE, { poolCid: depositPoolId, batch: { ...batch, requests } }, { stateCid, outcomes });
  await expect(swapSettlementLedger.findSettlement(pair)).rejects.toThrow();
});

it('records a skip reason from a newer pool package as Unknown and logs it, so the attempt still closes', async () => {
  using log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const result = { stateCid, outcomes: [{ tag: 'Skipped', value: { reason: 'Later' } }] };
  mockHistory(SETTLE_SWAPS_CHOICE, { poolCid: depositPoolId, batch }, result);
  await expect(swapSettlementLedger.findSettlement(attempt)).resolves.toMatchObject({
    outcome: 'found',
    result: { requestResults: { [inputAllocation]: { outcome: 'skipped', reason: 'Unknown' } } },
  });
  expect(log).toHaveBeenCalledWith(expect.stringContaining('Unknown skip reason in settlement: Later'));
});

it('requires the recorded pair before reporting a cancellation', async () => {
  mockHistory(CANCEL_REQUEST_CHOICE, { poolCid: depositPoolId, cancel }, {});
  await expect(swapSettlementLedger.findSettlement(cancellation)).resolves.toEqual({
    outcome: 'found',
    end: 11,
    result: {
      outcome: 'committed',
      requestResults: { [inputAllocation]: { outcome: 'returned', updateId: 'update' } },
    },
  });
  mockHistory(CANCEL_REQUEST_CHOICE, { poolCid: depositPoolId, cancel: { ...cancel, allocationCids: ['input'] } }, {});
  await expect(swapSettlementLedger.findSettlement(cancellation)).rejects.toThrow('recorded swap');
});
