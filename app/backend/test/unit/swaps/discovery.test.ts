import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, toSwapSettlementId } from '@canton-dex/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reconcileSwapRequests, retryUnresolvedSwaps, startSwapDiscovery } from '../../../src/swaps/discovery.js';
import * as store from '../../../src/swaps/store.js';
import { loadSwapRequestPage, selectCommittedSwap } from '../../../src/swaps/store.js';
import * as swapLedgerModule from '../../../src/swaps/swap-ledger.js';
import { operatorLedger } from '../../../src/venue/pools.js';
import { mockDepositReader } from '../../deposit-fixture.js';
import { createSwapTerms } from '../../swap-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const terms = createSwapTerms({ requestId: 'same-intent', settlementDeadline: '2026-12-09T15:00:00.000123Z' });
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
    await app.db.deleteFrom('swap_unindexed_withdrawals').execute();
    await app.db.deleteFrom('swap_unresolved_exercises').execute();
    await app.db.deleteFrom('swap_history_cursors').execute();
    await app.db.deleteFrom('swap_requests').execute();
    mockDepositReader();
    vi.spyOn(swapLedgerModule, 'loadSwapAllocationInterface').mockResolvedValue(venueTemplates.allocation);
  });

  it('recovers every pair bearing the same intent, including after restart and external withdrawal', async () => {
    const post = mockPage(0, 10, [transaction(3, [...swapEvents(0, 'first'), ...swapEvents(9, 'second')])]);
    await Promise.all([reconcileSwapRequests(app.db), reconcileSwapRequests(app.db)]);
    expect(post.mock.calls[0]?.[1]).toHaveProperty(
      'body.updateFormat.includeTransactions.eventFormat.filtersByParty.dvv.cumulative',
      [
        { identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.access.query } } } },
        {
          identifierFilter: {
            InterfaceFilter: { value: { interfaceId: venueTemplates.allocation.query, includeInterfaceView: true } },
          },
        },
      ],
    );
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

  it('shares the current scan and samples a newer horizon when the caller checked record time', async () => {
    const first = transaction(3, swapEvents(0, 'first'));
    const second = transaction(9, swapEvents(0, 'second'));
    const post = mockPage(0, 8, [first]);
    const end = vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(8).mockResolvedValueOnce(10);
    const firstReadStarted = Promise.withResolvers<undefined>();
    const releaseFirst = Promise.withResolvers<undefined>();
    post.mockImplementationOnce(async () => {
      firstReadStarted.resolve(undefined);
      await releaseFirst.promise;
      return { lowestPageOffsetExclusive: 0, highestPageOffsetInclusive: 8, updates: [first] };
    });
    post.mockResolvedValueOnce({ lowestPageOffsetExclusive: 8, highestPageOffsetInclusive: 10, updates: [second] });
    const firstScan = reconcileSwapRequests(app.db);
    await firstReadStarted.promise;
    const joined = reconcileSwapRequests(app.db);
    const later = reconcileSwapRequests(app.db, true);
    expect(end).toHaveBeenCalledOnce();
    releaseFirst.resolve(undefined);
    expect((await Promise.all([firstScan, joined, later])).map(({ endOffset }) => endOffset)).toEqual([8, 8, 10]);
    expect(end).toHaveBeenCalledTimes(2);
    expect(await app.db.selectFrom('swap_history_cursors').select('ledger_offset').execute()).toEqual([
      { ledger_offset: '10' },
    ]);
    expect(
      await app.db.selectFrom('swap_requests').select('input_allocation').orderBy('ledger_offset').execute(),
    ).toEqual([{ input_allocation: 'first-input' }, { input_allocation: 'second-input' }]);
  });

  it('indexes the rest of the page and later retries the pair with incomplete evidence', async () => {
    const malformed = swapEvents(0, 'incomplete').slice(0, 2);
    const first = transaction(3, swapEvents(0, 'good'));
    const later = transaction(9, swapEvents(0, 'later'));
    mockPage(0, 10, [first, transaction(5, malformed), transaction(8, [withdrawal('incomplete-input')]), later]);
    const history = await reconcileSwapRequests(app.db);
    expect(
      await app.db.selectFrom('swap_requests').select('input_allocation').orderBy('ledger_offset').execute(),
    ).toEqual([{ input_allocation: 'good-input' }, { input_allocation: 'later-input' }]);
    expect(await app.db.selectFrom('swap_unresolved_exercises').select('ledger_offset').execute()).toEqual([
      { ledger_offset: '5' },
    ]);
    await app.db.updateTable('swap_unresolved_exercises').set({ retry_at: '2020-01-01T00:00:00Z' }).execute();
    mockPage(4, 5, [transaction(5, swapEvents(0, 'incomplete'))]);
    await retryUnresolvedSwaps(app.db, history, vi.fn());
    expect(await app.db.selectFrom('swap_unresolved_exercises').selectAll().execute()).toEqual([]);
    expect(
      await app.db
        .selectFrom('swap_requests')
        .select('input_withdrawal_update_id')
        .where('input_allocation', '=', 'incomplete-input')
        .executeTakeFirst(),
    ).toEqual({ input_withdrawal_update_id: 'update-8' });
    expect(await app.db.selectFrom('swap_history_cursors').select('ledger_offset').execute()).toEqual([
      { ledger_offset: '10' },
    ]);
  });

  it('retries later updates when an earlier update is pruned and another retry fails', async () => {
    const incomplete = (offset: number, name: string) => transaction(offset, swapEvents(0, name).slice(0, 2));
    mockPage(0, 10, [incomplete(3, 'pruned'), incomplete(5, 'unavailable'), incomplete(9, 'repaired')]);
    const history = await reconcileSwapRequests(app.db);
    await app.db.updateTable('swap_unresolved_exercises').set({ retry_at: '2020-01-01T00:00:00Z' }).execute();

    const read = mockPage(8, 9, [transaction(9, swapEvents(0, 'repaired'))]);
    read.mockClear();
    read.mockRejectedValueOnce(new Error('Read unavailable'));
    vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 3 });
    const onError = vi.fn<(error: unknown) => void>();

    await retryUnresolvedSwaps(app.db, history, onError);

    expect(read).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: 'Could not retry unresolved swap at offset 5' });
    expect(await app.db.selectFrom('swap_requests').select('input_allocation').execute()).toEqual([
      { input_allocation: 'repaired-input' },
    ]);
    expect(
      await app.db.selectFrom('swap_unresolved_exercises').select('ledger_offset').orderBy('ledger_offset').execute(),
    ).toEqual([{ ledger_offset: '3' }, { ledger_offset: '5' }]);
  });

  it('does not checkpoint transactions returned out of order', async () => {
    mockPage(0, 10, [transaction(7, swapEvents(0, 'later')), transaction(4, swapEvents(0, 'earlier'))]);
    await expect(reconcileSwapRequests(app.db)).rejects.toThrow('incomplete');
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([]);
    expect(await app.db.selectFrom('swap_requests').selectAll().execute()).toEqual([]);
  });

  it('records the uncovered prefix and indexes available swaps after pruning', async () => {
    mockPage(4, 10, [transaction(9, swapEvents(0, 'available'))]);
    vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: 4 });
    await expect(reconcileSwapRequests(app.db)).resolves.toEqual({ dvv: 'dvv', endOffset: 10, prunedThrough: 4 });
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([
      { dvv: 'dvv', ledger_offset: '10', pruned_through: '4' },
    ]);
  });

  it('waits after a failed poll and returns to one-second polling after recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'loadSwapHistoryCursor').mockResolvedValue({ offset: 0, prunedThrough: 0 });
    vi.spyOn(store, 'listUnresolvedSwapOffsets').mockResolvedValue([]);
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
