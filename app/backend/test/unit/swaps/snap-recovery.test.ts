import type { SwapRecoveryPreparation } from '@canton-dex/shared';
import { CryptoKeyFormat, SigningKeyUsage, v30_topology as v30 } from '@canton-network/core-ledger-proto';
import { describe, expect, it, vi } from 'vitest';
import * as topology from '../../../src/onboarding/party-topology.js';
import { markSwapAllocationWithdrawn } from '../../../src/swaps/store.js';
import {
  createSwapRequestRow,
  createSwapTerms,
  mockSnapLedger,
  pauseSwapPool,
  swapHistoryForTest,
} from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';
import { venueSynchronizerId } from '../../venue-fixture.js';
import { computeSigningIdentity } from '../../../src/canton/party-topology.js';

describe.skipIf(!hasDatabase)('Snap swap recovery', () => {
  const app = useOnboardingApp();
  const path = '/v1/swap-requests/recovery';
  async function setupRecovery(subject: string) {
    const signer = await app.registerSigner(subject);
    await app.db.deleteFrom('onboardings').where('id', '=', signer.id).execute();
    const row = createSwapRequestRow(createSwapTerms(), signer.partyId, subject);
    await app.db.insertInto('swap_requests').values(row).execute();
    const inputAllocation = row.input_allocation;
    const format = CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO;
    const keys = [{ format, publicKey: Buffer.from(signer.publicKey, 'base64'), usage: [SigningKeyUsage.PROTOCOL] }];
    const mapping = v30.PartyToParticipant.create({ party: signer.partyId, partySigningKeys: { threshold: 1, keys } });
    const key = vi.spyOn(topology, 'loadEffectiveParty').mockResolvedValue(mapping);
    const prepare = async () => {
      const response = await app.request(subject, 'POST', path + '/prepare', { inputAllocation, leg: 'input' });
      return response.json<SwapRecoveryPreparation>();
    };
    const query = `?inputAllocation=${inputAllocation}&leg=input`;
    const submit = (signature: string, as = subject) =>
      app.request(as, 'POST', path + '/submit' + query, { signature });
    const status = () => app.request(subject, 'GET', path + '/status' + query);
    return { ...mockSnapLedger('revoked'), signer, inputAllocation, key, prepare, submit, status };
  }

  it('allows the owner to withdraw an expired allocation while the pool is paused', async () => {
    const t = await setupRecovery('snap-recovery-paused');
    await pauseSwapPool(app.db);
    const { snap, signerFingerprint } = await t.prepare();
    expect(signerFingerprint).toBe((await computeSigningIdentity(t.signer.publicKey)).fingerprint);
    const signature = t.signer.signHash(Buffer.from(snap.hash, 'base64'));
    expect((await t.submit(signature)).json()).toMatchObject({ outcome: 'pending' });
    expect(t.execute).toHaveBeenCalledOnce();
  });

  it('uses the owner’s active key after revocation and reconciles a lost reply without a second withdrawal', async () => {
    const t = await setupRecovery('snap-returned');
    const other = await app.registerSigner('snap-stranger');
    t.scan.mockRejectedValue(new Error('History unavailable'));
    const [first, second] = await Promise.all([t.prepare(), t.prepare()]);
    expect(second.snap).toEqual(first.snap);
    const hash = Buffer.from(first.snap.hash, 'base64');
    const signature = t.signer.signHash(hash);
    expect((await t.submit(signature, 'snap-stranger')).statusCode).toBe(503);
    t.scan.mockResolvedValueOnce(swapHistoryForTest);
    expect((await t.submit(signature, 'snap-stranger')).statusCode).toBe(404);
    expect((await t.submit(other.signHash(hash))).statusCode).toBe(400);
    expect(t.key).toHaveBeenCalledWith(t.signer.partyId, venueSynchronizerId);
    t.key.mockResolvedValueOnce(undefined);
    expect((await t.submit(signature)).statusCode).toBe(409);
    expect(t.execute).not.toHaveBeenCalled();
    t.execute.mockImplementationOnce(async () => {
      await markSwapAllocationWithdrawn(app.db, t.signer.partyId, t.inputAllocation, 'withdrawn');
      throw new Error('Response lost');
    });
    const confirmed = { outcome: 'confirmed', requestId: first.commandId };
    expect((await t.submit(signature)).json()).toEqual(confirmed);
    expect((await t.status()).json()).toEqual({
      inputAllocation: t.inputAllocation,
      leg: 'input',
      allocationCid: t.inputAllocation,
      outcome: 'confirmed',
    });
    expect((await t.submit(signature)).json()).toEqual(confirmed);
    expect(t.execute).toHaveBeenCalledOnce();
  });

  it('requires continuous history, an active allocation and the same preparation to prove expiry', async () => {
    const t = await setupRecovery('snap-expiry');
    const { snap, commandId } = await t.prepare();
    const expired = { ...snap, expiresAt: '2020-01-01T00:00:00Z', beginOffset: 10 };
    await app.db
      .updateTable('swap_requests')
      .set({ input_recovery_preparation: JSON.stringify(expired) })
      .where('input_allocation', '=', t.inputAllocation)
      .execute();
    const signature = t.signer.signHash(Buffer.from(snap.hash, 'base64'));
    const outcome = async () => (await t.submit(signature)).json<{ outcome: string }>().outcome;
    t.recorded.mockResolvedValue(true);
    t.scan.mockResolvedValue({ ...swapHistoryForTest, endOffset: 30 });
    t.lookup.mockResolvedValueOnce({});
    expect(await outcome()).toBe('pending');
    expect(await outcome()).toBe('expired');
    t.recorded.mockImplementationOnce(async () => {
      expect((await t.prepare()).commandId).toBe(commandId);
      return true;
    });
    expect(await outcome()).toBe('pending');
    expect((await t.submit(signature)).statusCode).toBe(400);
    expect(t.execute).not.toHaveBeenCalled();
  });
});
