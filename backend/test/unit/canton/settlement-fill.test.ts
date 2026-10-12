import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { LedgerEvent, Transaction } from '../../../src/canton/ledger.js';
import { byPackageId, PoolState, SwapReceipt } from '../../../src/canton/packages.js';
import {
  CantonSettlementLedger,
  confirm,
  projected,
  stopPreview,
  validStep,
} from '../../../src/canton/settlement-ledger.js';
import { numericText, numericUnits } from '../../../src/platform/decimal.js';
import {
  reference,
  swapRequest,
  type Fill,
  type Pending,
  type PreviewStep,
  type ProjectedPoolState,
  type Snapshot,
} from '../../../src/settlements/model.js';
import { RequestBlocked } from '../../../src/settlements/ports.js';
import type { Direction, Swap } from '../../../src/swaps/model.js';
import type { Instrument } from '../../../src/tokens/model.js';
import {
  createdEvent,
  pending as pendingFixture,
  swap as swapFixture,
  transaction as ledgerTransaction,
} from './fixtures.js';

const NOW = '2026-09-19T00:00:00Z';
const DEADLINE = '2026-09-19T00:01:00Z';
const BTC: Instrument = { admin: 'btc-admin', id: 'BTC' };
const USDC: Instrument = { admin: 'usdc-admin', id: 'USDC' };

function swap(direction: Direction, input: Instrument, output: Instrument): Swap {
  const id = randomUUID();
  return swapFixture({
    swapId: id,
    direction,
    inputInstrument: input,
    outputInstrument: output,
    expectedOut: '18',
    feeAmount: '0.003',
    minOut: '0',
    settlementDeadline: DEADLINE,
    allocationCids: [`input-${id}`, `output-${id}`],
    updateId: null,
  });
}

function pending(swaps: Swap[], feeBps?: string): Pending {
  const batch = pendingFixture(
    swaps,
    { stateId: 'before-state', baseReserve: '100', quoteReserve: '200', spotPrice: '2', invariant: '20000' },
    'SUBMITTING',
  );
  if (feeBps === undefined) return batch;
  return {
    ...batch,
    settlement: {
      ...batch.settlement,
      fills: swaps.toReversed().map((item) => ({
        requestId: item.swapId,
        amountOut: item.expectedOut,
        feeBps,
        actualFeeAmount: '999',
        outputInstrument: item.outputInstrument,
        type: 'swap',
      })),
    },
  };
}

function created(id: string, templateId: string, createArgument: unknown): LedgerEvent {
  return { created: createdEvent(id, templateId, createArgument, { offset: 43n, createdAt: NOW }) };
}

function receipt(batch: Pending, item: Swap, amount: string, direction: Direction): LedgerEvent {
  const [inputAllocation, outputAllocation] = item.allocationCids;
  return created(`receipt-${item.swapId}`, byPackageId(SwapReceipt), {
    dvv: 'dvv',
    venueOperator: 'operator',
    trader: item.trader,
    poolCid: item.poolId,
    inputAllocation,
    outputAllocation,
    batchId: batch.settlement.settlementId,
    terms: {
      requestId: item.swapId,
      direction,
      amountIn: numericText(numericUnits(item.amountIn)),
      minOut: numericText(numericUnits(item.minOut)),
      settlementDeadline: item.settlementDeadline,
    },
    amountOut: numericText(numericUnits(amount)),
    settledAt: NOW,
  });
}

function transaction(...receipts: LedgerEvent[]): Transaction {
  const state = {
    poolCid: 'pool',
    dvv: 'dvv',
    baseReserve: '100.0000000000',
    quoteReserve: '201.0000000000',
    lpTokenSupply: '1000.0000000000',
    baseHoldingCids: [],
    quoteHoldingCids: [],
  };
  return ledgerTransaction([...receipts, created('after-state', byPackageId(PoolState), state)], NOW, {
    updateId: 'confirmed-update',
    offset: 43n,
  });
}

describe('settlement fills', () => {
  it('mixed-direction receipts identify the committed batch without the old operator command id', async () => {
    const sellBase = swap('BaseToQuote', BTC, USDC);
    const sellQuote = { ...swap('QuoteToBase', USDC, BTC), amountIn: '2', feeAmount: '99' };
    const batch = pending([sellBase, sellQuote], '30');
    const tx = transaction(
      receipt(batch, sellQuote, '0.00123456', 'QuoteToBase'),
      receipt(batch, sellBase, '18.123456', 'BaseToQuote'),
    );
    const commands = { submit: vi.fn(), find: vi.fn() };
    const read = vi.fn(() => Promise.reject(new Error('Current config must not supply the execution fee')));
    const ledger = new CantonSettlementLedger(
      {
        activeInterfaceContracts: vi.fn(),
        primaryParty: () => Promise.resolve('successor'),
        storedCommands: vi.fn(),
        transactions: () => Promise.resolve([tx]),
      },
      { access: vi.fn(), dvv: () => Promise.resolve('dvv'), read, observe: read, settlementDisclosures: vi.fn() },
      commands,
      { inlineAllocation: vi.fn(), inlineSettlement: vi.fn() },
      { operations: vi.fn() },
    );
    const result = await ledger.recover(batch);
    expect(commands.submit).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(result).toBeDefined();
    if (!result) throw new Error('The committed batch must be recognized');
    expect(result.fills.map((fill) => fill.requestId)).toEqual([sellBase.swapId, sellQuote.swapId]);
    expect(result.fills.map((fill) => (fill.type === 'swap' ? fill.outputInstrument : null))).toEqual([USDC, BTC]);
    expect(result.fills.map((fill) => (fill.type === 'swap' ? fill.amountOut : null))).toEqual([
      '18.123456',
      '0.00123456',
    ]);
    expect(result.fills.map((fill) => (fill.type === 'swap' ? [fill.feeBps, fill.actualFeeAmount] : null))).toEqual([
      ['30', '0.003'],
      ['30', '0.006'],
    ]);
    expect(result.after.lpTokenSupply).toBe('1000');
  });

  it.each([
    ['0.0000000001', '1', '0.00000000000001'],
    ['1234567890123456789012345678.123456789', '9999', '1234444433334444443333444443.5556444433211'],
    ['1', '0', '0'],
  ])('preserves the exact fee for input %s at %s basis points', (amountIn, feeBps, expected) => {
    const item = { ...swap('BaseToQuote', BTC, USDC), amountIn, feeAmount: '99' };
    const batch = pending([item], feeBps);
    const fill = confirm(transaction(receipt(batch, item, '18', 'BaseToQuote')), batch).fills[0];
    expect(fill).toMatchObject({ type: 'swap', feeBps, actualFeeAmount: expected });
  });

  it('confirms legacy receipts with explicitly missing execution fees', () => {
    const item = swap('BaseToQuote', BTC, USDC);
    const batch = pending([item]);
    expect(confirm(transaction(receipt(batch, item, '18', 'BaseToQuote')), batch).fills[0]).toMatchObject({
      feeBps: null,
      actualFeeAmount: null,
    });
  });

  it('a receipt with another direction cannot mislabel the payment', () => {
    const item = swap('BaseToQuote', BTC, USDC);
    const batch = pending([item]);
    const tx = transaction(receipt(batch, item, '18.123456', 'QuoteToBase'));
    expect(() => confirm(tx, batch)).toThrow('Confirmed receipt direction differs from the request');
  });

  it('the forecast stops at the blocker without moving the remaining requests', () => {
    const requests = [
      swapRequest(swap('BaseToQuote', BTC, USDC)),
      swapRequest(swap('BaseToQuote', BTC, USDC)),
      swapRequest(swap('QuoteToBase', USDC, BTC)),
    ];
    const snapshot: Snapshot = {
      poolId: 'pool',
      paused: false,
      pausedAt: null,
      version: 'state:config',
      reserves: { stateId: 'state', baseReserve: '100', quoteReserve: '200', spotPrice: '2', invariant: '20000' },
      feeBps: '30',
      health: 'READY',
      reason: null,
      observedAt: NOW,
      ledgerOffset: 1n,
      lpTokenSupply: '10',
      initialRatio: '2',
    };
    const [first, second] = requests;
    if (!first || !second) throw new Error('Three requests');
    const initial = projected(snapshot);
    const after: ProjectedPoolState = {
      baseReserve: '101',
      quoteReserve: '198.1',
      lpTokenSupply: '10',
      spotPrice: '1.9613861386',
      invariant: '20008.1',
    };
    const fill: Fill = {
      requestId: reference(first).requestId,
      amountOut: '1.9',
      outputInstrument: USDC,
      type: 'swap',
    };
    const trace: PreviewStep[] = [];
    trace.push(validStep(first, fill, trace, initial, after));
    stopPreview(snapshot, requests, trace, new RequestBlocked(reference(second), 'MIN_OUT', 'Minimum not met'));
    expect(trace.map((step) => step.status)).toEqual(['VALID', 'BLOCKED', 'NOT_EVALUATED']);
    expect(trace[0]?.after).toEqual(after);
    expect(trace[0]?.outputs).toEqual([{ instrument: USDC, amount: '1.9', minimum: '0', headroomBps: '10000' }]);
    for (const step of trace.slice(1)) {
      expect(step.before).toEqual(after);
      expect(step.after).toBeNull();
      expect(step.fill).toBeNull();
    }
  });
});
