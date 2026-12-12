import { describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch, saveUnresolvedSwap } from '../../../src/swaps/store.js';
import { createSwapIntent, createSwapRequestRow, createSwapTerms } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('swap dispatch', () => {
  const app = useOnboardingApp();
  const grantCid = 'access';
  const synchronizerId = 'original-sync';

  async function dispatch(subject: string, beginOffset = 4) {
    const { partyId } = await app.registerSigner(subject);
    const terms = createSwapTerms({ settlementDeadline: '2020-01-01T00:00:00.123456Z' });
    const intent = { ...createSwapIntent(partyId, terms), beginOffset, synchronizerId };
    await insertSwapDispatch(app.db, intent);
    const path = `/v1/swap-requests/${terms.requestId}/status?grantCid=${grantCid}`;
    const status = (as = subject) => app.request(as, 'GET', path);
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const history = { dvv: 'dvv-' + subject, endOffset: 10, prunedThrough: 4 };
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(history);
    return { intent, terms, status, clock, scan, history };
  }

  it.each([
    ['pruned history', 3, 'other', 'pending'],
    ['incomplete evidence', 4, null, 'pending'],
    ['the same request', 4, 'own', 'pending'],
    ['an unrelated request', 4, 'other', 'expired'],
  ] as const)('checks coverage before expiry with %s', async (label, offset, match, outcome) => {
    const { intent, status, history } = await dispatch(toSubject('coverage', label), offset);
    const evidence = { dvv: history.dvv, offset: 9, nodeId: 1, partyId: intent.partyId, grantCid };
    const requestId = match === 'own' ? intent.requestId : match;
    await saveUnresolvedSwap(app.db, requestId ? { ...evidence, requestId } : evidence);
    expect((await status()).json()).toEqual({ requestId: intent.requestId, outcome });
  });

  it('confirms a late pair only for the owner after a fresh scan of the original synchronizer', async () => {
    const { intent, terms, status, clock, scan, history } = await dispatch('late-swap');
    await app.registerSigner('other-owner');
    expect((await status('other-owner')).statusCode).toBe(404);
    clock.mockRejectedValueOnce(new Error('Clock unavailable'));
    expect((await status()).json()).toMatchObject({ outcome: 'pending' });
    const cutoff = new Date(Date.parse('2020-01-01T00:00:00.124Z') + ledgerTimeToleranceMs).toISOString();
    expect(clock).toHaveBeenCalledExactlyOnceWith(synchronizerId, cutoff);
    scan.mockImplementationOnce(async () => {
      const row = createSwapRequestRow(terms, intent.partyId);
      await app.db
        .insertInto('swap_requests')
        .values({ ...row, ledger_offset: '10' })
        .execute();
      return history;
    });
    expect((await status()).json()).toEqual({ requestId: intent.requestId, outcome: 'confirmed' });
    expect(scan).toHaveBeenLastCalledWith(app.db, true);
  });
});
