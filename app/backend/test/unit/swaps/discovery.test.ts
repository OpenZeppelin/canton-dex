import {
  ALLOCATION_WITHDRAW_CHOICE,
  REQUEST_SWAP_CHOICE,
  toSwapSettlementId,
  type SwapTerms,
} from '@canton-dex/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileSwapRequests, startSwapDiscovery } from '../../../src/swaps/discovery.js';
import { loadSwapRequestPage, selectCommittedSwap } from '../../../src/swaps/store.js';
import { operatorLedger } from '../../../src/venue/pools.js';
import { mockDepositReader } from '../../deposit-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const terms: SwapTerms = {
  requestId: 'same-intent',
  direction: 'BaseToQuote',
  amountIn: '1',
  minOut: '2',
  settlementDeadline: '2026-12-09T15:00:00.000123Z',
};
const allocation = venueTemplates.allocation.id;
const settlement = { id: toSwapSettlementId(terms), cid: 'pool', executors: ['dvv'], meta: { values: {} } };

function swapEvents(node: number, prefix: string, signed = terms) {
  const inputAllocation = prefix + '-input';
  const outputAllocation = prefix + '-output';
  return [
    {
      ExercisedEvent: {
        templateId: venueTemplates.access.id,
        contractId: 'old-grant',
        nodeId: node,
        choice: REQUEST_SWAP_CHOICE,
        actingParties: ['trader'],
        exerciseResult: { trader: 'trader', terms: signed, inputAllocation, outputAllocation },
      },
    },
    ...[inputAllocation, outputAllocation].map((contractId) => ({
      CreatedEvent: {
        contractId,
        interfaceViews: [
          {
            interfaceId: allocation,
            viewStatus: { code: 0 },
            viewValue: { settlement: { ...settlement, id: toSwapSettlementId(signed) } },
          },
        ],
      },
    })),
  ];
}

function withdrawal(contractId: string, changes: object = {}) {
  return {
    ExercisedEvent: {
      contractId,
      choice: ALLOCATION_WITHDRAW_CHOICE,
      interfaceId: allocation,
      actingParties: ['trader'],
      exerciseResult: {
        output: { tag: 'AllocationResult_Withdrawn', value: {} },
        authorizerHoldingCids: {},
        meta: { values: {} },
      },
      ...changes,
    },
  };
}

function transaction(offset: number, events: object[]) {
  return {
    update: {
      Transaction: {
        value: {
          offset,
          events,
          updateId: 'update-' + String(offset),
          effectiveAt: '2026-12-09T14:00:00Z',
          synchronizerId: 'sync',
        },
      },
    },
  };
}

function mockPage(begin: number, end: number, events: object[]) {
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(end);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({});
  return vi.spyOn(operatorLedger.api, 'post').mockResolvedValue({
    lowestPageOffsetExclusive: begin,
    highestPageOffsetInclusive: end,
    updates: events,
  });
}

describe.skipIf(!hasDatabase)('swap ledger discovery', () => {
  const app = useOnboardingApp();
  beforeEach(async () => {
    await app.db.deleteFrom('swap_history_cursors').execute();
    await app.db.deleteFrom('swap_requests').execute();
    mockDepositReader();
  });

  it('recovers every pair bearing the same intent, including after restart and external withdrawal', async () => {
    const post = mockPage(0, 10, [transaction(3, [...swapEvents(0, 'first'), ...swapEvents(9, 'second')])]);
    await Promise.all([reconcileSwapRequests(app.db), reconcileSwapRequests(app.db)]);
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      body: {
        updateFormat: {
          includeTransactions: {
            eventFormat: {
              filtersByParty: {
                dvv: {
                  cumulative: [
                    { identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.access.query } } } },
                    {
                      identifierFilter: {
                        InterfaceFilter: {
                          value: { interfaceId: venueTemplates.allocation.query, includeInterfaceView: true },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    });
    await app.restart();
    mockPage(10, 25, [
      transaction(17, [withdrawal('first-output'), withdrawal('second-input', { actingParties: ['elsewhere'] })]),
      transaction(23, [
        withdrawal('second-input', { interfaceId: 'other' }),
        withdrawal('second-output', { exerciseResult: {} }),
      ]),
    ]);
    await reconcileSwapRequests(app.db);
    const list = () => app.db.selectFrom('swap_requests').selectAll().orderBy('node_id').execute();
    expect(await list()).toMatchObject([
      {
        input_allocation: 'first-input',
        terms,
        pool_id: 'pool',
        grant_id: 'old-grant',
        ledger_offset: '3',
        node_id: 0,
        swap_id: settlement.id,
        input_withdrawal_update_id: null,
        output_withdrawal_update_id: 'update-17',
      },
      {
        input_allocation: 'second-input',
        terms,
        node_id: 9,
        input_withdrawal_update_id: null,
        output_withdrawal_update_id: null,
      },
    ]);
    mockPage(25, 28, [transaction(28, [withdrawal('first-input')])]);
    await reconcileSwapRequests(app.db);
    expect((await list())[0]).toMatchObject({
      input_withdrawal_update_id: 'update-28',
      output_withdrawal_update_id: 'update-17',
    });
  });

  it('preserves Daml text in swap activity and keeps UUID correlation scoped to the owner and grant', async () => {
    const external = { ...terms, requestId: 'Árbol😀\0\\000-"fin"' };
    const reviewed = { ...terms, requestId: 'b48e001f-b433-4cf3-906d-5b39dace9593' };
    mockPage(0, 4, [transaction(4, swapEvents(0, 'external', external))]);
    await reconcileSwapRequests(app.db);
    mockPage(4, 8, [transaction(8, swapEvents(0, 'reviewed', reviewed))]);
    await reconcileSwapRequests(app.db);
    const page = (search: string) => loadSwapRequestPage(app.db, { partyId: 'trader' }, { search });
    expect((await page('ÁRBOL😀')).items).toMatchObject([{ terms: external, swapId: toSwapSettlementId(external) }]);
    expect((await page('\\000')).items.map((item) => item.terms.requestId)).toEqual([external.requestId]);
    expect((await page('😀\\000')).items).toEqual([]);
    expect((await page(reviewed.requestId)).items).toMatchObject([{ terms: reviewed }]);
    const intent = { partyId: 'trader', grantCid: 'old-grant', requestId: reviewed.requestId.toUpperCase() };
    expect(await selectCommittedSwap(app.db, intent).execute()).toEqual([{ input_allocation: 'reviewed-input' }]);
    expect(await selectCommittedSwap(app.db, { ...intent, partyId: 'another' }).execute()).toEqual([]);
  });

  it('commits the rest of its page when a concurrent reader has already saved a shorter prefix', async () => {
    const first = transaction(3, swapEvents(0, 'first'));
    const second = transaction(9, swapEvents(0, 'second'));
    const post = mockPage(0, 8, [first]);
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(10).mockResolvedValueOnce(8);
    const longPageStarted = Promise.withResolvers<undefined>();
    const prefixSaved = Promise.withResolvers<undefined>();
    post.mockImplementationOnce(async () => {
      longPageStarted.resolve(undefined);
      await prefixSaved.promise;
      return { lowestPageOffsetExclusive: 0, highestPageOffsetInclusive: 10, updates: [first, second] };
    });
    const longer = reconcileSwapRequests(app.db);
    await longPageStarted.promise;
    await reconcileSwapRequests(app.db);
    prefixSaved.resolve(undefined);
    await longer;
    expect(await app.db.selectFrom('swap_history_cursors').select('ledger_offset').execute()).toEqual([
      { ledger_offset: '10' },
    ]);
    expect(
      await app.db.selectFrom('swap_requests').select('input_allocation').orderBy('ledger_offset').execute(),
    ).toEqual([{ input_allocation: 'first-input' }, { input_allocation: 'second-input' }]);
  });

  it('leaves the whole page eligible for retry if a later pair has incomplete ledger evidence', async () => {
    const malformed = swapEvents(0, 'incomplete').slice(0, 2);
    const first = transaction(3, swapEvents(0, 'good'));
    mockPage(0, 10, [first, transaction(5, malformed)]);
    await expect(reconcileSwapRequests(app.db)).rejects.toThrow('no settlement view');
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([]);
    expect(await app.db.selectFrom('swap_requests').selectAll().execute()).toEqual([]);
    mockPage(0, 10, [first, transaction(5, swapEvents(0, 'incomplete'))]);
    await reconcileSwapRequests(app.db);
    expect(
      await app.db.selectFrom('swap_requests').select('input_allocation').orderBy('ledger_offset').execute(),
    ).toEqual([{ input_allocation: 'good-input' }, { input_allocation: 'incomplete-input' }]);
  });

  it('does not checkpoint transactions returned out of order', async () => {
    mockPage(0, 10, [transaction(7, swapEvents(0, 'later')), transaction(4, swapEvents(0, 'earlier'))]);
    await expect(reconcileSwapRequests(app.db)).rejects.toThrow('incomplete');
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([]);
    expect(await app.db.selectFrom('swap_requests').selectAll().execute()).toEqual([]);
  });

  it('refuses to advance past a pruned gap', async () => {
    mockPage(4, 10, []);
    vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 4 });
    await expect(reconcileSwapRequests(app.db)).rejects.toThrow('pruned');
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([]);
  });

  it('waits after a failed poll and returns to one-second polling after recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const error = new Error('Missing read rights');
    const readParty = vi.spyOn(operatorLedger, 'loadPrimaryParty').mockRejectedValueOnce(error);
    const ledgerRead = Promise.withResolvers<undefined>();
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockImplementation(() => {
      ledgerRead.resolve(undefined);
      return Promise.resolve(0);
    });
    const onError = vi.fn();
    const stop = startSwapDiscovery(app.db, onError);
    try {
      await vi.advanceTimersByTimeAsync(29_999);
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
      expect(readParty).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await ledgerRead.promise;
      await vi.advanceTimersByTimeAsync(999);
      expect(readParty).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(readParty).toHaveBeenCalledTimes(3);
    } finally {
      await stop();
      vi.useRealTimers();
    }
  });

  it('waits for the running poll on shutdown without starting another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const party = Promise.withResolvers<string>();
    const readParty = vi.spyOn(operatorLedger, 'loadPrimaryParty').mockReturnValueOnce(party.promise);
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(0);
    const stop = startSwapDiscovery(app.db, vi.fn());
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readParty).toHaveBeenCalledOnce();
      const stopped = vi.fn();
      const stopping = stop().then(stopped);
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).not.toHaveBeenCalled();
      party.resolve('operator');
      await stopping;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readParty).toHaveBeenCalledOnce();
    } finally {
      party.resolve('operator');
      await stop();
      vi.useRealTimers();
    }
  });
});
