import { describe, expect, it, vi } from 'vitest';
import { ledgerTimeToleranceMs } from '../../../src/canton/helpers.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { createSwapRequestRow, createSwapTerms } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('CIP-0103 swap status', () => {
  const app = useOnboardingApp();

  async function setupStatus(subject: string) {
    const { partyId } = await app.registerSigner(subject);
    const terms = createSwapTerms({ settlementDeadline: '2020-01-01T00:00:00.123456Z' });
    const path = `/v1/swap-requests/${terms.requestId}/status?grantCid=access`;
    const deadline = '&settlementDeadline=' + encodeURIComponent(terms.settlementDeadline);
    const status = (query = deadline) => app.request(subject, 'GET', path + query);
    const clock = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(true);
    const history = { dvv: 'dvv-' + subject, endOffset: 10 };
    const scan = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(history);
    return { partyId, terms, status, clock, scan, history };
  }

  it('expires a swap that a scan after its settlement deadline never recorded', async () => {
    const { terms, status } = await setupStatus('expired-swap');
    expect((await status()).json()).toEqual({ requestId: terms.requestId, outcome: 'expired' });
  });

  it('needs the settlement deadline and confirms a late pair after a fresh scan', async () => {
    const { partyId, terms, status, clock, scan, history } = await setupStatus('late-swap');
    expect((await status('')).statusCode).toBe(404);
    clock.mockRejectedValueOnce(new Error('Clock unavailable'));
    expect((await status()).json()).toMatchObject({ outcome: 'pending' });
    const cutoff = new Date(Date.parse('2020-01-01T00:00:00.123Z') + ledgerTimeToleranceMs).toISOString();
    expect(clock).toHaveBeenCalledExactlyOnceWith(cutoff);
    scan.mockImplementationOnce(async () => {
      const row = createSwapRequestRow(terms, partyId);
      await app.db
        .insertInto('swap_requests')
        .values({ ...row, ledger_offset: '10' })
        .execute();
      return history;
    });
    expect((await status()).json()).toEqual({ requestId: terms.requestId, outcome: 'confirmed' });
    expect(scan).toHaveBeenLastCalledWith(app.db, true);
  });
});
