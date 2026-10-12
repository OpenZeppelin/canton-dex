import { describe, expect, it, vi } from 'vitest';
import { MIN_OUT_KEY } from '../../../src/canton/allocations.js';
import type { Token } from '../../../src/canton/contracts.js';
import type { CreatedEvent } from '../../../src/canton/ledger.js';
import { AllocationInterface, byPackageId, Pool, PoolConfig, PoolState } from '../../../src/canton/packages.js';
import type { PoolSnapshot } from '../../../src/canton/pools.js';
import { CantonSettlementLedger } from '../../../src/canton/settlement-ledger.js';
import { settlementId, swapRequestOf } from '../../../src/canton/swap-ledger.js';
import { numericText, numericUnits } from '../../../src/platform/decimal.js';
import { swapRequest } from '../../../src/settlements/model.js';
import { readFill } from '../../../src/settlements/store.js';
import type { Swap } from '../../../src/swaps/model.js';
import type { Instrument } from '../../../src/tokens/model.js';
import { createdEvent, swap } from './fixtures.js';

const NOW = '2026-09-19T00:00:00Z';
const DEADLINE = '2026-09-19T00:01:00Z';
const BTC: Instrument = { admin: 'btc-admin', id: 'BTC' };
const USDC: Instrument = { admin: 'usdc-admin', id: 'USDC' };

function pool(): PoolSnapshot {
  const token = (instrument: Instrument): Token => ({
    instrument,
    decimals: 10n,
    allocationFactory: 'allocation-factory',
    settlementFactory: 'settlement-factory',
  });
  const route = {
    dvv: 'dvv',
    baseToken: token(BTC),
    quoteToken: token(USDC),
    lpToken: token({ admin: 'dvv', id: 'LP' }),
    baseAccount: { owner: 'dvv', provider: null, id: 'base' },
    quoteAccount: { owner: 'dvv', provider: null, id: 'quote' },
  };
  const config = { poolCid: 'pool', dvv: 'dvv', venueOperator: 'operator', feeBps: '50', initialRatio: '2' };
  const state = {
    poolCid: 'pool',
    dvv: 'dvv',
    baseReserve: '100',
    quoteReserve: '200',
    lpTokenSupply: '100.0000000001',
    baseHoldingCids: [],
    quoteHoldingCids: [],
  };
  return {
    poolId: 'pool',
    name: 'Pool',
    paused: false,
    pausedAt: null,
    offset: 99n,
    observedAt: NOW,
    poolEvent: createdEvent('pool', byPackageId(Pool), route),
    pool: route,
    configEvent: createdEvent('config', byPackageId(PoolConfig), config),
    config,
    stateEvent: createdEvent('state', byPackageId(PoolState), state),
    state,
    delegationEvent: null,
    health: 'READY',
    reason: null,
  };
}

function allocation(item: Swap, input: boolean): CreatedEvent {
  const request = swapRequestOf(item);
  const instrument = input ? item.inputInstrument : item.outputInstrument;
  const view = {
    settlement: { executors: ['dvv'], id: settlementId(request.terms), cid: item.poolId, meta: { values: {} } },
    allocation: {
      admin: instrument.admin,
      authorizer: { owner: item.trader, provider: null, id: '' },
      transferLegSides: [],
      settlementDeadline: DEADLINE,
      nextIterationFunding: input ? { [instrument.id]: numericText(numericUnits(item.amountIn)) } : {},
      committed: true,
      meta: { values: input ? { [MIN_OUT_KEY]: item.minOut } : {} },
    },
    numIterations: '0',
  };
  return createdEvent(
    input ? request.inputAllocation : request.outputAllocation,
    'issuer:Token:Allocation',
    {},
    {
      interfaceViews: [{ interfaceId: byPackageId(AllocationInterface), statusCode: 0, value: view }],
      signatories: [instrument.admin, item.trader],
    },
  );
}

describe('execution swap fees', () => {
  it('freezes the preflight configuration fee and exact LP supply, independently of the quote', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const current = pool();
      const item = swap({
        inputInstrument: BTC,
        outputInstrument: USDC,
        amountIn: '1.2345678901',
        minOut: '0',
        feeAmount: '99',
        settlementDeadline: DEADLINE,
      });
      const ledger = new CantonSettlementLedger(
        {
          activeInterfaceContracts: () => Promise.resolve([allocation(item, true), allocation(item, false)]),
          primaryParty: vi.fn(),
          storedCommands: vi.fn(),
          transactions: vi.fn(),
        },
        {
          access: vi.fn(),
          dvv: vi.fn(),
          read: () => Promise.resolve(current),
          observe: () => Promise.resolve(current),
          settlementDisclosures: vi.fn(),
        },
        { submit: vi.fn(), find: vi.fn() },
        { inlineAllocation: vi.fn(), inlineSettlement: vi.fn() },
        { operations: vi.fn() },
      );
      const snapshot = await ledger.snapshot('pool');
      expect(snapshot.reserves.lpTokenSupply).toBe('100.0000000001');
      const [fill] = await ledger.preflight(snapshot, [swapRequest(item)]);
      expect(fill).toMatchObject({ feeBps: '50', actualFeeAmount: '0.0061728394505' });
      expect(readFill(JSON.parse(JSON.stringify(fill)))).toEqual(fill);
    } finally {
      vi.useRealTimers();
    }
  });
});
