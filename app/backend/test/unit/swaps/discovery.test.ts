import { ALLOCATION_WITHDRAW_CHOICE, REQUEST_SWAP_CHOICE, toSwapSettlementId } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { reconcileSwapRequests, retryUnresolvedSwaps, startSwapDiscovery } from '../../../src/swaps/discovery.js';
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
  const list = async (search = '') =>
    (await store.loadSwapRequestPage(app.db, { partyId: 'trader' }, { search })).items;

  beforeEach(async () => {
    await sql`TRUNCATE swap_unindexed_withdrawals, swap_unresolved_exercises,
      swap_history_cursors, swap_requests`.execute(app.db);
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
    const pair = { terms: external, swapId: toSwapSettlementId(external), inputReturned: false };
    expect(await list('ÁRBOL😀')).toMatchObject([
      { ...pair, inputAllocation: 'second-input', outputReleased: false },
      { ...pair, inputAllocation: 'first-input', outputReleased: true },
    ]);
    expect(await list('😀\\000')).toEqual([]);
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

  it('repairs a pair and its withdrawal even when earlier retries are pruned or fail', async () => {
    mockPage(0, 10, [
      incompleteSwap(3, 'pruned'),
      incompleteSwap(5, 'unavailable'),
      incompleteSwap(7, 'repaired'),
      transaction(8, [withdrawal('repaired-input')]),
      swapUpdate(9, 'later'),
    ]);
    const history = await scan();
    expect(await list()).toMatchObject([{ inputAllocation: 'later-input' }]);
    await app.db.updateTable('swap_unresolved_exercises').set({ retry_at: '2020-01-01T00:00:00Z' }).execute();
    const post = mockPage(6, 7, [swapUpdate(7, 'repaired')], 3);
    post.mockClear().mockRejectedValueOnce(new Error('Unavailable'));
    const onError = vi.fn();
    const retry = () => retryUnresolvedSwaps(app.db, history, onError);
    await Promise.all([retry(), retry()]);
    expect(post).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'Could not retry unresolved swap at offset 5' }),
    );
    expect(await list()).toMatchObject([
      { inputAllocation: 'later-input' },
      { inputAllocation: 'repaired-input', inputReturned: true },
    ]);
    const unresolved = await app.db
      .selectFrom('swap_unresolved_exercises')
      .select('ledger_offset')
      .orderBy('ledger_offset')
      .execute();
    expect(unresolved).toEqual([{ ledger_offset: '3' }, { ledger_offset: '5' }]);
    expect(await store.loadSwapHistoryCursor(app.db, 'dvv')).toEqual({ offset: 10, prunedThrough: 0 });
  });

  it('retries the longest-waiting offset first even when a slow batch is already due again', async () => {
    await sql`
      INSERT INTO swap_unresolved_exercises (dvv, ledger_offset, node_id, retry_at)
      SELECT 'dvv', n, 0, now() - interval '1 minute' FROM generate_series(1, 9) n
    `.execute(app.db);
    const due = () => store.listUnresolvedSwapOffsets(app.db, 'dvv', 0);
    const first = await due();
    expect(first).toHaveLength(8);
    await Promise.all(first.map((offset) => store.claimSwapRetry(app.db, 'dvv', offset)));
    await sql`UPDATE swap_unresolved_exercises SET retry_at = retry_at - interval '1 minute'`.execute(app.db);
    expect((await due())[0]).toBe(9);
  });

  it('skips a pruned prefix but never checkpoints an out-of-order page', async () => {
    mockPage(4, 10, [swapUpdate(7, 'later'), swapUpdate(5, 'earlier')], 4);
    await expect(scan()).rejects.toThrow('incomplete');
    expect(await list()).toEqual([]);
    expect(await store.loadSwapHistoryCursor(app.db, 'dvv')).toEqual({ offset: 4, prunedThrough: 4 });
    mockPage(4, 10, [swapUpdate(9, 'available')], 4);
    await expect(scan()).resolves.toEqual({ dvv: 'dvv', endOffset: 10, prunedThrough: 4 });
    expect(await list()).toMatchObject([{ inputAllocation: 'available-input' }]);
  });

  it('backs off after failure, resumes polling and waits for the last scan on shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(store, 'loadSwapHistoryCursor').mockResolvedValue({ offset: 0, prunedThrough: 0 });
    vi.spyOn(store, 'listUnresolvedSwapOffsets').mockResolvedValue([]);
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
