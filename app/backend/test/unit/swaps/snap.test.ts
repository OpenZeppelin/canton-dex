import type { SnapSwapPreparation } from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { describe, expect, it, vi } from 'vitest';
import { createDepositHolding, depositPoolId as poolId, mockDepositVenue } from '../../deposit-fixture.js';
import { createSwapRequestRow, createSwapTerms, mockSnapLedger, pauseSwapPool } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('Snap swap requests', () => {
  const app = useOnboardingApp();
  const grantCid = 'access';

  async function setupSwap(subject: string) {
    const signer = await app.registerSigner(subject);
    const terms = createSwapTerms({ settlementDeadline: new Date(Date.now() + 300_000).toISOString() });
    const path = `/v1/swap-requests/${terms.requestId}`;
    const prepare = (review = terms) =>
      app.request(subject, 'PUT', path + '/prepare', { poolId, grantCid, terms: review });
    const submit = (signature: string) => app.request(subject, 'POST', path + '/submit?grantCid=access', { signature });
    const status = () => app.request(subject, 'GET', path + '/status?grantCid=access');
    const record = (signed = terms) =>
      app.db.insertInto('swap_requests').values(createSwapRequestRow(signed, signer.partyId)).execute();
    return { ...mockSnapLedger(signer.partyId), signer, terms, prepare, submit, status, record };
  }

  it('blocks first preparations during a pause and accepts an already prepared swap', async () => {
    const subject = 'swap-paused-snap';
    const t = await setupSwap(subject);
    const prepared = (await t.prepare()).json<SnapSwapPreparation>();
    const signature = t.signer.signHash(Buffer.from(prepared.snap.hash, 'base64'));
    await pauseSwapPool(app.db);
    const terms = createSwapTerms({ settlementDeadline: t.terms.settlementDeadline });
    const path = `/v1/swap-requests/${terms.requestId}/prepare`;
    const first = await app.request(subject, 'PUT', path, { poolId, grantCid, terms });
    expect(first.statusCode).toBe(409);
    expect(first.json()).toMatchObject({ code: 'POOL_PAUSED' });
    expect((await t.prepare()).json()).toEqual(prepared);
    expect((await t.submit(signature)).json()).toMatchObject({ outcome: 'pending' });
    expect(t.prepareSnap).toHaveBeenCalledOnce();
    expect(t.execute).toHaveBeenCalledOnce();
  });

  it('requires one covering holding and reuses a single preparation across tabs', async () => {
    const t = await setupSwap('swap-tabs');
    const small = ['a', 'b'].map((id) => createDepositHolding(id, 'A', '1.5', t.signer.partyId));
    t.listHoldings.mockResolvedValueOnce(small);
    expect((await t.prepare()).statusCode).toBe(409);
    expect(t.prepareSnap).not.toHaveBeenCalled();
    const [first, second] = await Promise.all([t.prepare(), t.prepare()]);
    expect(first.json()).toMatchObject({ outcome: 'prepared', terms: t.terms, inputHoldingCid: 'A' });
    expect(second.json()).toEqual(first.json());
    const conflict = await t.prepare({ ...t.terms, minOut: '1.5' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: 'REQUEST_ID_IN_USE' });
  });

  it.each([
    ['equivalent', '1.00', 200],
    ['conflicting', '0.5', 409],
  ] as const)('checks the %s pair indexed while Canton prepares the transaction', async (label, minOut, code) => {
    const t = await setupSwap('swap-race-' + label);
    t.prepareSnap.mockImplementationOnce(async () => {
      await t.record({ ...t.terms, minOut });
      return { preparedTransaction: 'unclaimed', hash: 'unused' };
    });
    const response = await t.prepare();
    expect(response.statusCode).toBe(code);
    if (code === 200) expect(response.json()).toEqual({ requestId: t.terms.requestId, outcome: 'confirmed' });
    const dispatch = await app.db
      .selectFrom('swap_snap_preparations')
      .select('request_id')
      .where('request_id', '=', t.terms.requestId)
      .executeTakeFirst();
    expect(dispatch).toBeUndefined();
  });

  it('retries only on explicit submission and never signs against a revoked grant', async () => {
    const t = await setupSwap('swap-retry');
    const { snap } = (await t.prepare()).json<SnapSwapPreparation>();
    const signature = t.signer.signHash(Buffer.from(snap.hash, 'base64'));
    expect((await t.submit(t.signer.signHash(Buffer.alloc(32)))).statusCode).toBe(400);
    t.execute
      .mockRejectedValueOnce(new Error('Response lost'))
      .mockRejectedValueOnce({ grpcCodeValue: grpcStatus.INVALID_ARGUMENT });
    expect((await t.submit(signature)).json()).toMatchObject({ outcome: 'pending' });
    expect((await t.status()).json()).toMatchObject({ outcome: 'pending' });
    expect(t.execute).toHaveBeenCalledOnce();
    const rejected = await t.submit(signature);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ code: 'SWAP_REJECTED' });
    mockDepositVenue('another-party');
    expect((await t.submit(signature)).statusCode).toBe(403);
    await t.record();
    expect((await t.submit(signature)).json()).toMatchObject({ outcome: 'confirmed' });
    expect(t.execute.mock.calls.map((call) => call[2])).toEqual([snap.preparedTransaction, snap.preparedTransaction]);
  });

  it('does not confirm different signed terms or expire a swap before its record time', async () => {
    const t = await setupSwap('swap-expiry');
    const { snap } = (await t.prepare()).json<SnapSwapPreparation>();
    await t.record({ ...t.terms, minOut: '0.5' });
    expect((await t.prepare()).statusCode).toBe(409);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(snap.expiresAt) + 1);
    expect((await t.status()).json()).toMatchObject({ outcome: 'pending' });
    expect(t.recorded).toHaveBeenCalledWith(snap.expiresAt);
    t.recorded.mockResolvedValue(true);
    expect((await t.status()).json()).toMatchObject({ outcome: 'expired' });
    await t.record({ ...t.terms, amountIn: '2.0000000000' });
    expect((await t.status()).json()).toMatchObject({ outcome: 'confirmed' });
    expect(t.execute).not.toHaveBeenCalled();
  });
});
