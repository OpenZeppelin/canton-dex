import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, toSwapSettlementId } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { reconcileSwapRequests, startSwapDiscovery } from '../../../src/swaps/discovery.js';
import * as store from '../../../src/swaps/store.js';
import * as swapLedgerModule from '../../../src/swaps/swap-ledger.js';
import { operatorLedger } from '../../../src/venue/pools.js';
import { mockDepositReader } from '../../deposit-fixture.js';
import { createSwapTerms } from '../../swap-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const terms = createSwapTerms({ requestId: 'same-intent', settlementDeadline: '2026-12-09T15:00:00.000123Z' });
const meta = { values: {} };

function swapEvents(prefix: string, signed = terms, nodeId = 0) {
  const [inputAllocation, outputAllocation] = [prefix + '-input', prefix + '-output'];
  const exerciseResult = { trader: 'trader', terms: signed, inputAllocation, outputAllocation };
  const grant = { templateId: venueTemplates.access.id, contractId: 'old-grant', actingParties: ['trader'] };
  const viewValue = { settlement: { id: toSwapSettlementId(signed), cid: 'pool', executors: ['dvv'], meta } };
  const interfaceViews = [{ interfaceId: venueTemplates.allocation.id, viewStatus: { code: 0 }, viewValue }];
  return [
    { ExercisedEvent: { ...grant, nodeId, choice: REQUEST_SWAP_CHOICE, exerciseResult } },
    ...[inputAllocation, outputAllocation].map((contractId) => ({ CreatedEvent: { contractId, interfaceViews } })),
  ];
}

function withdrawal(contractId: string, changes: object = {}) {
  const exerciseResult = { output: { tag: 'AllocationResult_Withdrawn', value: {} }, authorizerHoldingCids: {}, meta };
  const exercise = { contractId, choice: ALLOCATION_WITHDRAW_CHOICE, interfaceId: venueTemplates.allocation.id };
  return { ExercisedEvent: { ...exercise, actingParties: ['trader'], exerciseResult, ...changes } };
}

function transaction(offset: number, events: object[]) {
  const value = { offset, events, updateId: 'update-' + String(offset), synchronizerId: 'sync' };
  return { update: { Transaction: { value: { ...value, effectiveAt: '2026-12-09T14:00:00Z' } } } };
}

const swapUpdate = (offset: number, prefix: string, signed = terms) => transaction(offset, swapEvents(prefix, signed));
const incompleteSwap = (offset: number, prefix: string) => transaction(offset, swapEvents(prefix).slice(0, 2));

function mockPage(begin: number, end: number, updates: object[], prunedOffset = 0) {
  vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(end);
  vi.spyOn(operatorLedger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: prunedOffset });
  const page = { lowestPageOffsetExclusive: begin, highestPageOffsetInclusive: end, updates };
  return vi.spyOn(operatorLedger.api, 'post').mockResolvedValue(page);
}

describe.skipIf(!hasDatabase)('swap ledger discovery', () => {
  const app = useOnboardingApp();
  const scan = (fresh = false) => reconcileSwapRequests(app.db, fresh);
  const list = () =>
    app.db
      .selectFrom('swap_requests')
      .select([
        'input_allocation as inputAllocation',
        sql<boolean>`input_withdrawal_update_id is not null`.as('inputReturned'),
        sql<boolean>`output_withdrawal_update_id is not null`.as('outputReleased'),
      ])
      .orderBy('ledger_offset', 'desc')
      .orderBy('node_id', 'desc')
      .execute();

  beforeEach(async () => {
    await sql`TRUNCATE swap_history_cursors, swap_requests`.execute(app.db);
    mockDepositReader();
    vi.spyOn(swapLedgerModule, 'loadSwapAllocationInterface').mockResolvedValue(venueTemplates.allocation);
  });

  it('keeps both pairs for one external ID and applies only the owner’s withdrawals after restart', async () => {
    const external = { ...terms, requestId: 'Árbol😀\0\\000-"fin"' };
    const pairs = [...swapEvents('first', external), ...swapEvents('second', external, 9)];
    const post = mockPage(0, 10, [transaction(3, pairs)]);
    await scan();
    const filter = 'body.updateFormat.includeTransactions.eventFormat.filtersByParty.dvv.cumulative';
    expect(post.mock.calls[0]?.[1]).toHaveProperty(filter, [
      { identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.access.query } } } },
      {
        identifierFilter: {
          InterfaceFilter: { value: { interfaceId: venueTemplates.allocation.query, includeInterfaceView: true } },
        },
      },
    ]);
    await app.restart();
    mockPage(10, 25, [
      transaction(17, [withdrawal('first-output'), withdrawal('second-input', { actingParties: ['elsewhere'] })]),
      transaction(23, [
        withdrawal('second-input', { interfaceId: 'other' }),
        withdrawal('second-output', { exerciseResult: {} }),
      ]),
    ]);
    await scan();
    expect(await list()).toEqual([
      { inputAllocation: 'second-input', inputReturned: false, outputReleased: false },
      { inputAllocation: 'first-input', inputReturned: false, outputReleased: true },
    ]);
  });

  it('shares the current scan but waits for a new ledger end after a record-time check', async () => {
    const post = mockPage(8, 10, [swapUpdate(9, 'second')]);
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(8);
    post.mockResolvedValueOnce({
      lowestPageOffsetExclusive: 0,
      highestPageOffsetInclusive: 8,
      updates: [swapUpdate(3, 'first')],
    });
    const scans = await Promise.all([scan(), scan(), scan(true)]);
    expect(scans.map(({ endOffset }) => endOffset)).toEqual([8, 8, 10]);
    expect((await list()).map((swap) => swap.inputAllocation)).toEqual(['second-input', 'first-input']);
  });

  it('stops at a swap it cannot decode, then indexes it and its withdrawal once it decodes', async () => {
    const withdrawn = transaction(8, [withdrawal('broken-input')]);
    mockPage(0, 10, [swapUpdate(3, 'earlier'), incompleteSwap(7, 'broken'), withdrawn]);
    await expect(scan()).rejects.toThrow('no settlement view');
    expect(await list()).toEqual([]);
    expect(await store.loadSwapHistoryCursor(app.db, 'dvv')).toBe(0);
    mockPage(0, 10, [swapUpdate(3, 'earlier'), swapUpdate(7, 'broken'), withdrawn]);
    await scan();
    expect(await list()).toMatchObject([
      { inputAllocation: 'broken-input', inputReturned: true },
      { inputAllocation: 'earlier-input', inputReturned: false },
    ]);
    expect(await store.loadSwapHistoryCursor(app.db, 'dvv')).toBe(10);
  });

  it('never checkpoints an out-of-order page or a pruned range', async () => {
    mockPage(0, 10, [swapUpdate(7, 'later'), swapUpdate(5, 'earlier')]);
    await expect(scan()).rejects.toThrow('incomplete');
    mockPage(0, 10, [swapUpdate(9, 'available')], 4);
    await expect(scan()).rejects.toThrow('incomplete');
    expect(await list()).toEqual([]);
    expect(await store.loadSwapHistoryCursor(app.db, 'dvv')).toBe(0);
    mockPage(0, 10, [swapUpdate(9, 'available')]);
    await expect(scan()).resolves.toEqual({ dvv: 'dvv', endOffset: 10 });
    expect(await list()).toMatchObject([{ inputAllocation: 'available-input' }]);
  });

  it('backs off after failure, resumes polling and waits for the last scan on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'loadSwapHistoryCursor').mockResolvedValue(0);
    const error = new Error('Missing read rights');
    const party = vi.spyOn(operatorLedger, 'loadPrimaryParty').mockRejectedValueOnce(error);
    const end = Promise.withResolvers<number>();
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(0).mockReturnValue(end.promise);
    const log = { error: vi.fn() };
    const stop = startSwapDiscovery({ db: app.db, log });
    onTestFinished(() => {
      end.resolve(0);
      return stop().finally(() => vi.useRealTimers());
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(log.error).toHaveBeenCalledExactlyOnceWith({ err: error }, 'Swap reconciliation failed');
    expect(party).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(party).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    const stopped = vi.fn();
    const stopping = stop().then(stopped);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stopped).not.toHaveBeenCalled();
    end.resolve(0);
    await stopping;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(party).toHaveBeenCalledTimes(3);
  });
});
