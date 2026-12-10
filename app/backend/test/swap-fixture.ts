import { randomBytes, randomUUID } from 'node:crypto';
import { toSwapSettlementId, type PartyChallenge, type SwapTerms } from '@canton-dex/shared';
import { expect, vi, type MockInstance } from 'vitest';
import * as interactive from '../src/canton/interactive-submission.js';
import type { LedgerApi } from '../src/canton/ledger.js';
import { requestLedger } from '../src/liquidity-requests/request-ledger.js';
import * as discovery from '../src/swaps/discovery.js';
import type { insertSwapDispatch } from '../src/swaps/store.js';
import * as swapLedger from '../src/swaps/swap-ledger.js';
import { depositPoolId } from './deposit-fixture.js';
import { createFakeLedger } from './ledger-fixture.js';
import { APPROVE, createDelegated, type useOnboardingApp } from './unit/onboarding/harness.js';

export const swapHistoryForTest = { dvv: 'dvv', endOffset: 0, prunedThrough: 0 };
import { venueTemplates } from './venue-fixture.js';

/** An approved trader whose CIP-0103 party the DEX linked through a Ping. */
export async function linkTrader(app: ReturnType<typeof useOnboardingApp>, trader: string, poolId: string) {
  const { id } = await app.apply(trader);
  app.loadOperatorPools.mockResolvedValueOnce(createDelegated([poolId]));
  expect((await app.review('operator', id, { ...APPROVE, approvedPoolIds: [poolId] })).statusCode).toBe(200);
  const partyId = trader + '::participant-namespace';
  app.ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
  app.ledger.hasPing.mockResolvedValue(true);
  app.ledger.issue.mockResolvedValue({
    updateId: 'grant-update',
    grants: [{ poolId, contractId: 'access', issuer: 'dvv' }],
  });
  const route = `/v1/onboardings/${id}/party`;
  const { preparationId } = (
    await app.request(trader, 'POST', route + '/challenge', { partyId })
  ).json<PartyChallenge>();
  expect((await app.request(trader, 'POST', route + '/confirm', { preparationId })).statusCode).toBe(200);
  return partyId;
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

/** A dispatch on the `access` grant whose settlement deadline passed in 2020. */
export const createSwapIntent = (partyId: string, changes: Partial<Parameters<typeof insertSwapDispatch>[1]> = {}) => ({
  partyId,
  grantCid: 'access',
  requestId: randomUUID(),
  settlementDeadline: '2020-01-01T00:00:00Z',
  synchronizerId: 'sync',
  ...changes,
});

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
    synchronizer_id: 'sync',
  };
}

/** Makes the venue find each contract it looks up, as an active `templateId` contract with a ten-minute registry limit. */
export function mockContractLookup(lookup: MockInstance<LedgerApi['post']>, templateId: string) {
  vi.spyOn(swapLedger, 'loadSwapAllocationInterface').mockResolvedValue(venueTemplates.allocation);
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => ({
      created: {
        createdEvent: {
          contractId: body.contractId,
          templateId,
          createdEventBlob: `${body.contractId}-blob`,
          createArgument: { config: { maxTTL: { microseconds: '600000000' } } },
        },
      },
    }),
  });
  lookup.mockImplementation(api.post);
}

/** Replaces the Snap ledger calls. Each preparation is a new transaction with the hash that `createHash` returns. */
export function mockSnapLedger(createHash = () => randomBytes(32)) {
  vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(swapHistoryForTest);
  return {
    prepareSnap: vi
      .spyOn(interactive, 'prepareSubmission')
      .mockImplementation(() =>
        Promise.resolve({ preparedTransaction: randomUUID(), hash: createHash().toString('base64') }),
      ),
    execute: vi.spyOn(interactive, 'executeSubmission').mockResolvedValue(undefined),
    recorded: vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(false),
  };
}
