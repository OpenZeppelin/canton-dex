import { randomBytes, randomUUID } from 'node:crypto';
import { toSwapSettlementId, type SwapTerms } from '@canton-dex/shared';
import { onTestFinished, vi } from 'vitest';
import * as interactive from '../src/canton/interactive-submission.js';
import { requestLedger } from '../src/liquidity-requests/request-ledger.js';
import type { Db } from '../src/platform/database.js';
import * as discovery from '../src/swaps/discovery.js';
import * as swapLedger from '../src/swaps/swap-ledger.js';
import * as pools from '../src/venue/pools.js';
import { savePoolPause } from '../src/venue/store.js';
import { depositPoolId, mockDepositVenue } from './deposit-fixture.js';
import { createContract, createFakeLedger } from './ledger-fixture.js';
import { venueSynchronizerId, venueTemplates } from './venue-fixture.js';

export const swapHistoryForTest = { dvv: 'dvv', endOffset: 0 };

export async function pauseSwapPool(db: Db) {
  await savePoolPause(db, { poolId: depositPoolId, paused: true });
  onTestFinished(async () => {
    await savePoolPause(db, { poolId: depositPoolId, paused: false });
  });
}

/** Reviewed terms whose settlement deadline passed in 2020. */
export const createSwapTerms = (changes: Partial<SwapTerms> = {}): SwapTerms => ({
  requestId: randomUUID(),
  direction: 'BaseToQuote',
  amountIn: '2',
  minOut: '1',
  settlementDeadline: '2020-01-01T00:00:00Z',
  ...changes,
});

export function createSwapIntent(partyId: string, { requestId, settlementDeadline }: SwapTerms) {
  return { partyId, grantCid: 'access', requestId, settlementDeadline };
}

/** A pair already observed on the ledger, before either allocation has been withdrawn. */
export function createSwapRequestRow(terms: SwapTerms, partyId: string, updateId: string = randomUUID()) {
  return {
    trader_party: partyId,
    terms: JSON.stringify(terms),
    swap_id: toSwapSettlementId(terms),
    pool_id: depositPoolId,
    grant_id: 'access',
    update_id: updateId,
    input_allocation: updateId + '-input',
    output_allocation: updateId + '-output',
    created_at: new Date().toISOString(),
    ledger_offset: '1',
    node_id: 0,
  };
}

export function mockSwapVenue(partyId: string) {
  const venue = mockDepositVenue(partyId);
  const createArgument = { config: { maxTTL: { microseconds: '600000000' } } };
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body: { contractId } }: { body: { contractId: string } }) => ({
      created: { createdEvent: { ...createContract('registry:Token:Allocation', contractId, {}), createArgument } },
    }),
  });
  venue.lookup.mockImplementation(api.post);
  vi.spyOn(swapLedger, 'loadSwapAllocationInterface').mockResolvedValue(venueTemplates.allocation);
  vi.spyOn(pools.operatorLedger, 'loadLedgerEnd').mockResolvedValue(0);
  vi.spyOn(pools, 'loadSynchronizerId').mockResolvedValue(venueSynchronizerId);
  const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(swapHistoryForTest);
  return { ...venue, scan };
}

export function mockSnapLedger(partyId: string) {
  const prepareSnap = vi
    .spyOn(interactive, 'prepareSubmission')
    .mockImplementation(() =>
      Promise.resolve({ preparedTransaction: randomUUID(), hash: randomBytes(32).toString('base64') }),
    );
  return {
    ...mockSwapVenue(partyId),
    prepareSnap,
    execute: vi.spyOn(interactive, 'executeSubmission').mockResolvedValue(undefined),
    recorded: vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(false),
  };
}
