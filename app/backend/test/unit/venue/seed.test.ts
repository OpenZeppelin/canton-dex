import { afterEach, expect, it, vi } from 'vitest';
import * as canton from '../../../src/canton/ledger.js';
import type { Transaction } from '../../../src/canton/ledger.js';
import * as pools from '../../../src/venue/pools.js';
import { operatorLedger } from '../../../src/venue/pools.js';
import {
  getSeedAllocations,
  listSeedAvailability,
  prepareSeed,
  verifySeedAllocations,
} from '../../../src/venue/seed.js';
import { createDepositHolding } from '../../deposit-fixture.js';

const operator = 'operator';
const dvv = 'issuer';
const meta = { values: {} };
const terms = {
  operator,
  dvv,
  registryCid: 'registry',
  factoryCid: 'factory',
  feeBps: 30,
  base: { admin: dvv, id: 'A', decimals: 2, amount: '1.25' },
  quote: { admin: dvv, id: 'B', decimals: 3, amount: '3' },
  settlementDeadline: '2026-01-01T00:00:00.123Z',
};
const settlement = { id: 'seed:pool:12500000000:30000000000:1767225600123000', executors: [dvv], cid: 'factory', meta };
const cids = { baseAllocation: 'base', quoteAllocation: 'quote' };

function mockSeedLedger(contracts: readonly { contractId: string; view: object; signatories?: readonly string[] }[]) {
  const activeContracts = contracts.map(({ view, signatories = [operator, dvv], ...event }) => {
    const interfaceViews = [{ viewValue: view, viewStatus: { code: 0 } }];
    const createdEvent = { ...event, signatories, interfaceViews };
    return { contractEntry: { JsActiveContract: { createdEvent } } };
  });
  vi.spyOn(operatorLedger.api, 'loadLedgerEnd').mockResolvedValue(1);
  vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({ activeAtOffset: 1, activeContracts });
}

afterEach(() => vi.restoreAllMocks());

const base = createDepositHolding('a', 'A', '2', operator);
const quote = createDepositHolding('b', 'B', '3', operator);

it('prepares both budgets under one settlement', async () => {
  mockSeedLedger([base, quote]);
  const commands = await prepareSeed('pool', terms);
  expect(commands).toMatchObject(
    [terms.base, terms.quote].map(({ id, amount }) => ({
      ExerciseCommand: {
        contractId: 'registry',
        choice: 'AllocationFactory_Allocate',
        choiceArgument: {
          settlement,
          actors: [operator],
          inputHoldingCids: [id.toLowerCase()],
          allocation: { nextIterationFunding: { [id]: amount }, committed: true, authorizer: { owner: operator } },
        },
      },
    })),
  );
});

const createCompleted = (allocationCid: string) => ({
  tag: 'AllocationInstructionResult_Completed',
  value: { allocationCid },
});
const failed = { tag: 'AllocationInstructionResult_Failed', value: {} };
const pending = { tag: 'AllocationInstructionResult_Pending', value: { allocationInstructionCid: 'instruction' } };
const noCids = { baseAllocation: null, quoteAllocation: null };
it.each([
  ['both complete', [createCompleted('base'), createCompleted('quote')], { ...cids, outcome: 'funded' }],
  ['one fails', [failed, createCompleted('quote')], { ...noCids, quoteAllocation: 'quote', outcome: 'rejected' }],
  ['both fail', [failed, failed], { ...noCids, outcome: 'rejected' }],
  ['one fails and the other is pending', [failed, pending], { ...noCids, outcome: 'pending' }],
  ['one fails and the other is missing', [failed], { ...noCids, outcome: 'pending' }],
] as const)('keeps completed allocations when %s', async (_label, outputs, expected) => {
  mockSeedLedger([base, quote]);
  const commands = await prepareSeed('pool', terms);
  const events = outputs.map((output, i) => {
    const command = commands[i];
    if (!command || !('ExerciseCommand' in command)) throw new Error('Expected an exercise');
    const exerciseResult = { output, authorizerChangeCids: {}, meta };
    const { templateId: interfaceId, ...args } = command.ExerciseCommand;
    return { ExercisedEvent: { ...args, interfaceId, actingParties: [operator], exerciseResult } };
  });
  expect(getSeedAllocations({ events } as Transaction, terms)).toEqual(expected);
});

it.each([
  ['no issuer signature', { ...base, signatories: [operator] }],
  ['another owner', createDepositHolding('a', 'A', '2')],
] as const)('rejects a holding with %s', async (_label, holding) => {
  mockSeedLedger([holding, quote]);
  await expect(prepareSeed('pool', terms)).rejects.toThrow(/available holding/);
});

function createSeedView(contractId: string, token: typeof terms.base, changes = {}) {
  return {
    contractId,
    view: {
      settlement,
      numIterations: '0',
      holdingCids: ['locked'],
      createdAt: '2026-01-01T00:00:00Z',
      expiresAt: null,
      originalAllocationCid: null,
      availableActions: [],
      meta,
      allocation: {
        admin: dvv,
        authorizer: { owner: operator, provider: null, id: '' },
        meta: { values: { registry: 'annotation' } },
        transferLegSides: [],
        committed: true,
        nextIterationFunding: { [token.id]: token.amount },
        settlementDeadline: terms.settlementDeadline,
        ...changes,
      },
    },
  };
}

const left = createSeedView('base', terms.base);
const right = createSeedView('quote', { ...terms.quote, amount: '3.0' });
it('accepts registry metadata on both allocations with the reviewed budgets', async () => {
  mockSeedLedger([right, left]);
  await expect(verifySeedAllocations('pool', terms, cids)).resolves.toBeUndefined();
});

it.each([
  ['no allocations', []],
  ['one allocation', [left]],
  ['missing admin', [left, { ...right, signatories: [operator] }]],
  ['missing provider', [left, { ...right, signatories: [dvv] }]],
  ['changed amount', [left, createSeedView('quote', { ...terms.quote, amount: '30' })]],
  [
    'changed deadline',
    [createSeedView('base', terms.base, { settlementDeadline: '2026-01-01T00:00:00.123001Z' }), right],
  ],
  ['another pool', [left, { ...right, view: { ...right.view, settlement: { ...settlement, id: 'different' } } }]],
] as const)('rejects seed evidence with %s', async (_label, events) => {
  mockSeedLedger(events);
  await expect(verifySeedAllocations('pool', terms, cids)).rejects.toThrow(/seed allocation/i);
});

it('rejects a repeated allocation CID', async () => {
  await expect(verifySeedAllocations('pool', terms, { ...cids, quoteAllocation: 'base' })).rejects.toThrow(/distinct/);
});

it('reads the record time once for every seed, and only after a deadline passed', async () => {
  vi.spyOn(pools, 'loadSynchronizerId').mockResolvedValue('synchronizer');
  const recordTimeMs = Date.parse('2000-01-01T00:02:00Z');
  const findRecordTime = vi.spyOn(canton, 'findRecordTime').mockResolvedValue(BigInt(recordTimeMs) * 1_000_000n);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2000-01-01T00:05:00Z'));
  const deadlines = ['2000-01-01T00:00:00.000Z', '2000-01-01T00:01:30.000Z', '2000-01-01T01:00:00.000Z'];
  const availability = await listSeedAvailability(deadlines);
  expect(availability.map(({ canRecover }) => canRecover)).toEqual([true, false, false]);
  expect(findRecordTime).toHaveBeenCalledOnce();
  findRecordTime.mockClear();
  await listSeedAvailability(deadlines.slice(2));
  expect(findRecordTime).not.toHaveBeenCalled();
});

it.each([
  ['the synchronizer lookup', 'loadSynchronizerId'],
  ['the record time', 'findRecordTime'],
] as const)('reports no seed recoverable when %s fails', async (_label, failing) => {
  vi.spyOn(pools, 'loadSynchronizerId').mockResolvedValue('synchronizer');
  vi.spyOn(canton, 'findRecordTime').mockResolvedValue(10n ** 30n);
  const failure = new Error('Expected exactly one venue synchronizer');
  if (failing === 'loadSynchronizerId') vi.mocked(pools.loadSynchronizerId).mockRejectedValue(failure);
  else vi.mocked(canton.findRecordTime).mockRejectedValue(failure);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2000-01-01T00:05:00Z'));
  expect(await listSeedAvailability(['2000-01-01T00:00:00.000Z'])).toEqual([
    { recoverAfterMs: Date.parse('2000-01-01T00:01:00Z'), canRecover: false },
  ]);
});
