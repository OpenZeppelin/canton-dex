import { describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch, saveUnresolvedSwap } from '../../../src/swaps/store.js';
import { createSwapIntent, createSwapRequestRow, createSwapTerms, swapHistoryForTest } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('swap dispatch', () => {
  const app = useOnboardingApp();

  async function insertSignerDispatch(subject: string, changes: Parameters<typeof createSwapIntent>[1] = {}) {
    const intent = createSwapIntent((await app.registerSigner(subject)).partyId, changes);
    const path = `/v1/swap-requests/${intent.requestId}/status?grantCid=${intent.grantCid}`;
    const status = (url = path, as = subject) => app.request(as, 'GET', url);
    return { intent, path, status, inserted: await insertSwapDispatch(app.db, intent) };
  }

  it('lets only one browser dispatch an intent, including after a restart', async () => {
    const intent = createSwapIntent('trader');
    const claims = await Promise.all([insertSwapDispatch(app.db, intent), insertSwapDispatch(app.db, intent)]);
    expect(claims.toSorted()).toEqual([false, true]);
    await app.restart();
    expect(await insertSwapDispatch(app.db, intent)).toBe(false);
    expect(await insertSwapDispatch(app.db, { ...intent, grantCid: 'another-grant' })).toBe(true);
    expect(await insertSwapDispatch(app.db, { ...intent, partyId: 'another-trader' })).toBe(true);
  });

  it('waits for the original synchronizer and a complete scan before expiring an owner’s intent', async () => {
    const changes = { synchronizerId: 'original-sync', settlementDeadline: '2020-01-01T00:00:00.123456Z' };
    const { intent, path, status, inserted } = await insertSignerDispatch('swap-status-owner', changes);
    await app.registerSigner('different-status-owner');
    expect(inserted).toBe(true);
    expect((await status(path, 'different-status-owner')).statusCode).toBe(404);
    expect((await status(path.replace(intent.grantCid, 'another-grant'))).statusCode).toBe(404);
    expect((await status(`${path}&settlementDeadline=2000-01-01T00:00:00Z`)).statusCode).toBe(400);
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(false);
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(swapHistoryForTest);
    expect((await status()).json()).toEqual({ requestId: intent.requestId, outcome: 'pending' });
    const safeCutoff = new Date(Date.parse('2020-01-01T00:00:00.124Z') + ledgerTimeToleranceMs).toISOString();
    expect(clock).toHaveBeenCalledExactlyOnceWith(intent.synchronizerId, safeCutoff);
    expect(clock).toHaveBeenCalledBefore(scan);
    clock.mockRejectedValueOnce(new Error('Record time unavailable'));
    expect((await status()).json()).toMatchObject({ outcome: 'pending' });
    clock.mockResolvedValue(true);
    scan.mockRejectedValueOnce(new Error('Participant history unavailable'));
    expect((await status()).statusCode).toBe(503);
    expect((await status()).json()).toMatchObject({ outcome: 'expired' });
    expect(scan).toHaveBeenLastCalledWith(app.db, true);
  });

  it.each([
    ['predates the pruned prefix', 3, 'none', 'pending'],
    ['starts at the covered boundary', 4, 'none', 'expired'],
    ['has an unresolved pair', 4, 'own', 'pending'],
    ['has an unrelated unresolved pair', 4, 'other', 'expired'],
  ] as const)('reports the correct expiry when a dispatch %s', async (example, beginOffset, unresolved, outcome) => {
    const { intent, status, inserted } = await insertSignerDispatch(toSubject('coverage', example), { beginOffset });
    expect(inserted).toBe(true);
    const requestId = { none: undefined, own: intent.requestId, other: 'unrelated-request' }[unresolved];
    if (requestId)
      await saveUnresolvedSwap(app.db, { dvv: swapHistoryForTest.dvv, offset: 9, nodeId: 1, ...intent, requestId });
    vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const coveredHistory = { ...swapHistoryForTest, endOffset: 10, prunedThrough: 4 };
    vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(coveredHistory);
    expect((await status()).json()).toEqual({ requestId: intent.requestId, outcome });
  });

  it('confirms a late pair discovered after observing the cutoff and preserves that result without a grant', async () => {
    const { intent, path, status } = await insertSignerDispatch('swap-late-status');
    const { partyId, requestId, grantCid, settlementDeadline, synchronizerId } = intent;
    const terms = createSwapTerms({ requestId });
    const late = { grant_id: grantCid, synchronizer_id: synchronizerId, created_at: settlementDeadline, node_id: 1 };
    const row = { ...createSwapRequestRow(terms, partyId, 'late'), ...late, pool_id: 'pool', ledger_offset: '10' };
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockImplementationOnce(async () => {
      expect(clock).toHaveBeenCalledOnce();
      await app.db.insertInto('swap_requests').values(row).execute();
      return swapHistoryForTest;
    });
    const confirmed = { requestId, outcome: 'confirmed' };
    expect((await status()).json()).toEqual(confirmed);
    expect((await status()).json()).toEqual(confirmed);
    const uppercase = requestId.toUpperCase();
    expect((await status(path.replace(requestId, uppercase))).json()).toEqual({ ...confirmed, requestId: uppercase });
    expect(scan).toHaveBeenCalledOnce();
    expect(clock).toHaveBeenCalledOnce();
  });
});
