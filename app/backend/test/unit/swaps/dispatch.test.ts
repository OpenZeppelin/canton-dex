import { describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch } from '../../../src/swaps/store.js';
import { createSwapIntent, createSwapRequestRow, createSwapTerms } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('swap dispatch', () => {
  const app = useOnboardingApp();
  const grantCid = 'access';

  async function dispatch(subject: string) {
    const { partyId } = await app.registerSigner(subject);
    const terms = createSwapTerms({ settlementDeadline: '2020-01-01T00:00:00.123456Z' });
    const intent = { ...createSwapIntent(partyId, terms), beginOffset: 4 };
    await insertSwapDispatch(app.db, intent);
    const path = `/v1/swap-requests/${terms.requestId}/status?grantCid=${grantCid}`;
    const status = (as = subject) => app.request(as, 'GET', path);
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const history = { dvv: 'dvv-' + subject, endOffset: 10 };
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(history);
    return { intent, terms, status, clock, scan, history };
  }

  it('expires a dispatch that a scan after its deadline never recorded', async () => {
    const { intent, status } = await dispatch('expired-swap');
    expect((await status()).json()).toEqual({ requestId: intent.requestId, outcome: 'expired' });
  });

  it('confirms a late pair only for the owner after a fresh scan', async () => {
    const { intent, terms, status, clock, scan, history } = await dispatch('late-swap');
    await app.registerSigner('other-owner');
    expect((await status('other-owner')).statusCode).toBe(404);
    clock.mockRejectedValueOnce(new Error('Clock unavailable'));
    expect((await status()).json()).toMatchObject({ outcome: 'pending' });
    const cutoff = new Date(Date.parse('2020-01-01T00:00:00.124Z') + ledgerTimeToleranceMs).toISOString();
    expect(clock).toHaveBeenCalledExactlyOnceWith(cutoff);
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
