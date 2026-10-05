import { randomUUID } from 'node:crypto';
import type { CreatedEvent, LedgerEvent, Transaction } from '../../../src/canton/ledger.js';
import {
  reference,
  swapRequest,
  type Pending,
  type QueueRequest,
  type Reserves,
} from '../../../src/settlements/model.js';
import type { Swap } from '../../../src/swaps/model.js';

const EPOCH = '1970-01-01T00:00:00Z';
const NOW = '2026-09-19T00:00:00Z';

/** Neutral event fields; each test supplies the concrete template and its authority evidence. */
export function createdEvent(
  contractId: string,
  templateId: string,
  createArgument: unknown = {},
  overrides: Partial<CreatedEvent> = {},
): CreatedEvent {
  return {
    offset: 1n,
    contractId,
    templateId,
    createArgument,
    createdEventBlob: '',
    interfaceViews: [],
    signatories: [],
    observers: [],
    createdAt: EPOCH,
    ...overrides,
  };
}

export function transaction(
  events: readonly LedgerEvent[],
  time = EPOCH,
  overrides: Partial<Transaction> = {},
): Transaction {
  return {
    updateId: 'update',
    commandId: '',
    offset: 1n,
    synchronizerId: 'synchronizer',
    recordTime: time,
    effectiveAt: time,
    events,
    ...overrides,
  };
}

export function swap(overrides: Partial<Swap> = {}): Swap {
  return {
    swapId: randomUUID(),
    quoteId: randomUUID(),
    poolId: 'pool',
    poolName: 'Pool',
    trader: 'trader',
    direction: 'BaseToQuote',
    inputInstrument: { admin: 'issuer', id: 'BTC' },
    outputInstrument: { admin: 'issuer', id: 'USDC' },
    amountIn: '1',
    expectedOut: '10',
    feeAmount: '0.01',
    minOut: '9',
    settlementDeadline: NOW,
    status: 'SETTLING',
    arrivalSequence: 1n,
    createdAt: NOW,
    submittedAt: NOW,
    updatedAt: NOW,
    settlementId: null,
    amountOut: null,
    allocationCids: ['input', 'output'],
    updateId: 'submission',
    errorCode: null,
    error: null,
    canWithdraw: false,
    ...overrides,
  };
}

export function pending(swaps: readonly Swap[], before: Reserves, status: Pending['settlement']['status']): Pending {
  const id = randomUUID();
  const requests: QueueRequest[] = swaps.map((item) => swapRequest(item));
  return {
    settlement: {
      settlementId: id,
      poolId: 'pool',
      trigger: 'MANUAL',
      status,
      requests: requests.map(reference),
      fills: [],
      before,
      after: null,
      policyVersion: 0n,
      createdAt: NOW,
      updatedAt: NOW,
      updateId: null,
      errorCode: null,
      error: null,
      retryOf: null,
    },
    requests,
    commandId: id,
    beginOffset: 42n,
    stateVersion: `${before.stateId}:config`,
    selection: null,
  };
}
