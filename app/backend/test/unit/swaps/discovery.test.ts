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
  const listInputs = () =>
    app.db.selectFrom('swap_requests').select('input_allocation').orderBy('ledger_offset').execute();
  const listOffsets = (table: 'swap_history_cursors' | 'swap_unresolved_exercises') =>
    app.db.selectFrom(table).select('ledger_offset').orderBy('ledger_offset').execute();
  beforeEach(async () => {
    await sql`TRUNCATE swap_unindexed_withdrawals, swap_unresolved_exercises,
      swap_history_cursors, swap_requests`.execute(app.db);
    mockDepositReader();
    vi.spyOn(swapLedgerModule, 'loadSwapAllocationInterface').mockResolvedValue(venueTemplates.allocation);
  });

  it('recovers every pair bearing the same intent, including after restart and external withdrawal', async () => {
    const post = mockPage(0, 10, [transaction(3, [...swapEvents('first'), ...swapEvents('second', terms, 9)])]);
    await Promise.all([reconcileSwapRequests(app.db), reconcileSwapRequests(app.db)]);
    const cumulative = 'body.updateFormat.includeTransactions.eventFormat.filtersByParty.dvv.cumulative';
    const interfaceFilter = { interfaceId: venueTemplates.allocation.query, includeInterfaceView: true };
    expect(post.mock.calls[0]?.[1]).toHaveProperty(cumulative, [
      { identifierFilter: { TemplateFilter: { value: { templateId: venueTemplates.access.query } } } },
      { identifierFilter: { InterfaceFilter: { value: interfaceFilter } } },
    ]);
    await app.restart();
    const foreign = withdrawal('second-input', { interfaceId: 'other' });
    mockPage(10, 25, [
      transaction(17, [withdrawal('first-output'), withdrawal('second-input', { actingParties: ['elsewhere'] })]),
      transaction(23, [foreign, withdrawal('second-output', { exerciseResult: {} })]),
    ]);
    await reconcileSwapRequests(app.db);
    const list = () => app.db.selectFrom('swap_requests').selectAll().orderBy('node_id').execute();
    const first = { input_allocation: 'first-input', terms, pool_id: 'pool', grant_id: 'old-grant', node_id: 0 };
    const withdrawals = { input_withdrawal_update_id: null, output_withdrawal_update_id: 'update-17' };
    expect(await list()).toMatchObject([
      { ...first, ledger_offset: '3', swap_id: toSwapSettlementId(terms), ...withdrawals },
      { input_allocation: 'second-input', terms, node_id: 9, ...withdrawals, output_withdrawal_update_id: null },
    ]);
    mockPage(25, 28, [transaction(28, [withdrawal('first-input')])]);
    await reconcileSwapRequests(app.db);
    expect((await list())[0]).toMatchObject({ ...withdrawals, input_withdrawal_update_id: 'update-28' });
  });

  it('preserves Daml text in swap activity and keeps UUID correlation scoped to the owner and grant', async () => {
    const external = { ...terms, requestId: 'Árbol😀\0\\000-"fin"' };
    const reviewed = { ...terms, requestId: 'b48e001f-b433-4cf3-906d-5b39dace9593' };
    mockPage(0, 8, [swapUpdate(4, 'external', external), swapUpdate(8, 'reviewed', reviewed)]);
    await reconcileSwapRequests(app.db);
    const page = (search: string) => store.loadSwapRequestPage(app.db, { partyId: 'trader' }, { search });
    expect((await page('ÁRBOL😀')).items).toMatchObject([{ terms: external, swapId: toSwapSettlementId(external) }]);
    expect((await page('\\000')).items.map((item) => item.terms.requestId)).toEqual([external.requestId]);
    expect((await page('😀\\000')).items).toEqual([]);
    expect((await page(reviewed.requestId)).items).toMatchObject([{ terms: reviewed }]);
    const intent = { partyId: 'trader', grantCid: 'old-grant', requestId: reviewed.requestId.toUpperCase() };
    expect(await store.selectCommittedSwap(app.db, intent).execute()).toEqual([{ input_allocation: 'reviewed-input' }]);
    expect(await store.selectCommittedSwap(app.db, { ...intent, partyId: 'another' }).execute()).toEqual([]);
  });

  it('shares the current scan and samples a newer horizon when the caller checked record time', async () => {
    const post = mockPage(8, 10, [swapUpdate(9, 'second')]);
    const end = vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(8);
    const [started, release] = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
    post.mockImplementationOnce(async () => {
      started.resolve(undefined);
      await release.promise;
      return { lowestPageOffsetExclusive: 0, highestPageOffsetInclusive: 8, updates: [swapUpdate(3, 'first')] };
    });
    const firstScan = reconcileSwapRequests(app.db);
    await started.promise;
    const scans = [firstScan, reconcileSwapRequests(app.db), reconcileSwapRequests(app.db, true)];
    expect(end).toHaveBeenCalledOnce();
    release.resolve(undefined);
    expect((await Promise.all(scans)).map(({ endOffset }) => endOffset)).toEqual([8, 8, 10]);
    expect(end).toHaveBeenCalledTimes(2);
    expect(await listOffsets('swap_history_cursors')).toEqual([{ ledger_offset: '10' }]);
    expect(await listInputs()).toEqual([{ input_allocation: 'first-input' }, { input_allocation: 'second-input' }]);
  });

  it('indexes the rest of the page and later retries the pair with incomplete evidence', async () => {
    const withdrawn = transaction(8, [withdrawal('incomplete-input')]);
    mockPage(0, 10, [swapUpdate(3, 'good'), incompleteSwap(5, 'incomplete'), withdrawn, swapUpdate(9, 'later')]);
    const history = await reconcileSwapRequests(app.db);
    expect(await listInputs()).toEqual([{ input_allocation: 'good-input' }, { input_allocation: 'later-input' }]);
    expect(await listOffsets('swap_unresolved_exercises')).toEqual([{ ledger_offset: '5' }]);
    await app.db.updateTable('swap_unresolved_exercises').set({ retry_at: '2020-01-01T00:00:00Z' }).execute();
    mockPage(4, 5, [swapUpdate(5, 'incomplete')]);
    await retryUnresolvedSwaps(app.db, history, vi.fn());
    expect(await app.db.selectFrom('swap_unresolved_exercises').selectAll().execute()).toEqual([]);
    const repaired = app.db.selectFrom('swap_requests').where('input_allocation', '=', 'incomplete-input');
    const row = await repaired.select('input_withdrawal_update_id').executeTakeFirst();
    expect(row).toEqual({ input_withdrawal_update_id: 'update-8' });
    expect(await listOffsets('swap_history_cursors')).toEqual([{ ledger_offset: '10' }]);
  });

  it('retries later updates when an earlier update is pruned and another retry fails', async () => {
    mockPage(0, 10, [incompleteSwap(3, 'pruned'), incompleteSwap(5, 'unavailable'), incompleteSwap(9, 'repaired')]);
    const history = await reconcileSwapRequests(app.db);
    await app.db.updateTable('swap_unresolved_exercises').set({ retry_at: '2020-01-01T00:00:00Z' }).execute();
    const read = mockPage(8, 9, [swapUpdate(9, 'repaired')], 3);
    read.mockClear().mockRejectedValueOnce(new Error('Read unavailable'));
    const onError = vi.fn<(error: unknown) => void>();
    await retryUnresolvedSwaps(app.db, history, onError);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]?.[0]).toMatchObject({ message: 'Could not retry unresolved swap at offset 5' });
    expect(await listInputs()).toEqual([{ input_allocation: 'repaired-input' }]);
    expect(await listOffsets('swap_unresolved_exercises')).toEqual([{ ledger_offset: '3' }, { ledger_offset: '5' }]);
  });

  it('does not checkpoint transactions returned out of order', async () => {
    mockPage(0, 10, [swapUpdate(7, 'later'), swapUpdate(4, 'earlier')]);
    await expect(reconcileSwapRequests(app.db)).rejects.toThrow('incomplete');
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([]);
    expect(await app.db.selectFrom('swap_requests').selectAll().execute()).toEqual([]);
  });

  it('records the uncovered prefix and indexes available swaps after pruning', async () => {
    mockPage(4, 10, [swapUpdate(9, 'available')], 4);
    await expect(reconcileSwapRequests(app.db)).resolves.toEqual({ dvv: 'dvv', endOffset: 10, prunedThrough: 4 });
    const cursor = { dvv: 'dvv', ledger_offset: '10', pruned_through: '4' };
    expect(await app.db.selectFrom('swap_history_cursors').selectAll().execute()).toEqual([cursor]);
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
    onTestFinished(() => stop().finally(() => vi.useRealTimers()));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(readParty).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await ledgerRead.promise;
    await vi.advanceTimersByTimeAsync(999);
    expect(readParty).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(readParty).toHaveBeenCalledTimes(3);
  });

  it('waits for the running poll on shutdown without starting another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const party = Promise.withResolvers<string>();
    const readParty = vi.spyOn(operatorLedger, 'loadPrimaryParty').mockReturnValueOnce(party.promise);
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValue(0);
    const stop = startSwapDiscovery(app.db, vi.fn());
    onTestFinished(() => {
      party.resolve('operator');
      return stop().finally(() => vi.useRealTimers());
    });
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
  });
});
