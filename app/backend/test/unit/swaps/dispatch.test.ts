import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch } from '../../../src/swaps/store.js';
import { createSwapRequestRow } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('swap dispatch', () => {
  const app = useOnboardingApp();

  it('lets only one browser dispatch an intent, including after a restart', async () => {
    const intent = {
      partyId: 'trader',
      grantCid: 'grant',
      requestId: randomUUID(),
      settlementDeadline: '2020-01-01T00:00:00Z',
      synchronizerId: 'sync',
    };
    const claims = await Promise.all([insertSwapDispatch(app.db, intent), insertSwapDispatch(app.db, intent)]);
    expect(claims.toSorted()).toEqual([false, true]);
    await app.restart();
    expect(await insertSwapDispatch(app.db, intent)).toBe(false);
    expect(await insertSwapDispatch(app.db, { ...intent, grantCid: 'another-grant' })).toBe(true);
    expect(await insertSwapDispatch(app.db, { ...intent, partyId: 'another-trader' })).toBe(true);
  });
  it('waits for the original synchronizer and a complete scan before expiring an owner’s intent', async () => {
    const subject = 'swap-status-owner';
    const { partyId } = await app.registerSigner(subject);
    await app.registerSigner('different-status-owner');
    const intent = {
      partyId,
      grantCid: 'old-grant',
      requestId: randomUUID(),
      synchronizerId: 'original-sync',
      settlementDeadline: '2020-01-01T00:00:00.123456Z',
    };
    expect(await insertSwapDispatch(app.db, intent)).toBe(true);
    const path = `/v1/swap-requests/${intent.requestId}/status?grantCid=${intent.grantCid}`;
    expect((await app.request('different-status-owner', 'GET', path)).statusCode).toBe(404);
    expect((await app.request(subject, 'GET', path.replace('old-grant', 'another-grant'))).statusCode).toBe(404);
    expect((await app.request(subject, 'GET', `${path}&settlementDeadline=2000-01-01T00:00:00Z`)).statusCode).toBe(400);
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(false);
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(undefined);
    const status = () => app.request(subject, 'GET', path);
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
  });

  it('confirms a late pair discovered after observing the cutoff and preserves that result without a grant', async () => {
    const subject = 'swap-late-status';
    const { partyId } = await app.registerSigner(subject);
    const intent = {
      partyId,
      grantCid: 'revoked-grant',
      requestId: randomUUID(),
      synchronizerId: 'sync',
      settlementDeadline: '2020-01-01T00:00:00Z',
    };
    await insertSwapDispatch(app.db, intent);
    const path = `/v1/swap-requests/${intent.requestId}/status?grantCid=${intent.grantCid}`;
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const terms = {
      requestId: intent.requestId,
      direction: 'BaseToQuote' as const,
      amountIn: '1',
      minOut: '2',
      settlementDeadline: intent.settlementDeadline,
    };
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockImplementationOnce(async () => {
      expect(clock).toHaveBeenCalledOnce();
      await app.db
        .insertInto('swap_requests')
        .values({
          ...createSwapRequestRow(terms, partyId, 'late'),
          pool_id: 'pool',
          grant_id: intent.grantCid,
          ledger_offset: '10',
          node_id: 1,
          created_at: intent.settlementDeadline,
          synchronizer_id: intent.synchronizerId,
        })
        .execute();
    });
    expect((await app.request(subject, 'GET', path)).json()).toEqual({
      requestId: intent.requestId,
      outcome: 'confirmed',
    });
    expect((await app.request(subject, 'GET', path)).json()).toEqual({
      requestId: intent.requestId,
      outcome: 'confirmed',
    });
    const uppercase = intent.requestId.toUpperCase();
    expect((await app.request(subject, 'GET', path.replace(intent.requestId, uppercase))).json()).toEqual({
      requestId: uppercase,
      outcome: 'confirmed',
    });
    expect(scan).toHaveBeenCalledOnce();
    expect(clock).toHaveBeenCalledOnce();
  });
});
