import { ALLOCATION_WITHDRAW_CHOICE, toSwapRecoveryCommandId, type SwapRecoveryPreparation } from '@canton-dex/shared';
import { CryptoKeyFormat, SigningKeyUsage, v30_topology as v30 } from '@canton-network/core-ledger-proto';
import { describe, expect, it, vi } from 'vitest';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { mockDepositVenue } from '../../deposit-fixture.js';
import * as fixture from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('Snap swap recovery', () => {
  const app = useOnboardingApp();
  const path = '/v1/swap-requests/recovery';
  async function setupSnapRecovery(subject: string) {
    const signer = await app.registerSigner(subject);
    await app.db.deleteFrom('onboardings').where('id', '=', signer.id).execute();
    const revoked = { grant_id: 'revoked', created_at: '2019-12-31T23:00:00Z', synchronizer_id: 'original-sync' };
    const row = { ...fixture.createSwapRequestRow(fixture.createSwapTerms(), signer.partyId, subject), ...revoked };
    const { input_allocation: inputAllocation, output_allocation: outputAllocation } = row;
    await app.db.insertInto('swap_requests').values(row).execute();
    const { lookup } = mockDepositVenue('no-active-grant');
    fixture.mockContractLookup(lookup, 'registry:Allocation:Allocation');
    const format = CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO;
    const keys = [{ format, publicKey: Buffer.from(signer.publicKey, 'base64'), usage: [SigningKeyUsage.PROTOCOL] }];
    const mapping = v30.PartyToParticipant.create({ party: signer.partyId, partySigningKeys: { threshold: 1, keys } });
    const key = vi.spyOn(topology, 'loadEffectiveParty').mockResolvedValue(mapping);
    const prepare = (leg: SwapRecoveryPreparation['leg'], as = subject) =>
      app.request(as, 'POST', path + '/prepare', { inputAllocation, leg });
    const submit = (leg: SwapRecoveryPreparation['leg'], signature: string, as = subject) =>
      app.request(as, 'POST', path + '/submit?inputAllocation=' + inputAllocation + '&leg=' + leg, { signature });
    return { signer, inputAllocation, outputAllocation, key, lookup, prepare, submit, ...fixture.mockSnapLedger() };
  }

  it.each(['input', 'output'] as const)(
    'prepares the %s leg for its owner despite revoked access and unavailable swap history',
    async (leg) => {
      const t = await setupSnapRecovery(toSubject('snap-owner', leg));
      const grant = vi.spyOn(requestLedger, 'findRequestPool');
      const stranger = toSubject('snap-other-owner', leg);
      await app.registerSigner(stranger);
      expect((await t.prepare(leg, stranger)).statusCode).toBe(404);
      vi.spyOn(discovery, 'reconcileSwapRequests').mockRejectedValue(new Error('History unavailable'));
      const pair = await Promise.all([t.prepare(leg), t.prepare(leg)]);
      expect(pair.map((response) => response.statusCode)).toEqual([200, 200]);
      const result = pair[0].json<SwapRecoveryPreparation>();
      const competing = pair[1].json<SwapRecoveryPreparation>();
      expect(Number.isSafeInteger(result.reportedAtMs) && Number.isSafeInteger(competing.reportedAtMs)).toBe(true);
      expect(competing).toEqual({ ...result, reportedAtMs: competing.reportedAtMs });
      const cid = leg === 'input' ? t.inputAllocation : t.outputAllocation;
      expect(result).toMatchObject({
        inputAllocation: t.inputAllocation,
        leg,
        synchronizerId: 'original-sync',
        commandId: await toSwapRecoveryCommandId(cid),
        disclosedContract: { contractId: cid },
      });
      const argument = { actors: [t.signer.partyId], extraArgs: { context: { values: {} }, meta: { values: {} } } };
      const command = { templateId: result.allocationInterfaceId, contractId: cid, choice: ALLOCATION_WITHDRAW_CHOICE };
      expect(t.prepareSnap).toHaveBeenCalledWith(
        expect.anything(),
        { partyId: t.signer.partyId, synchronizerId: 'original-sync' },
        [{ ExerciseCommand: { ...command, choiceArgument: argument } }],
        [result.disclosedContract],
        expect.any(String),
        result.commandId,
      );
      expect(grant).not.toHaveBeenCalled();
    },
  );

  it('verifies the owner and the saved leg hash before execution and confirms a lost reply from ledger evidence', async () => {
    const t = await setupSnapRecovery('snap-returned');
    const other = await app.registerSigner('snap-wrong-key');
    const { snap, commandId } = (await t.prepare('input')).json<SwapRecoveryPreparation>();
    const hash = Buffer.from(snap.hash, 'base64');
    const signature = t.signer.signHash(hash);
    expect((await t.submit('input', signature, 'snap-wrong-key')).statusCode).toBe(404);
    expect((await t.submit('output', signature)).statusCode).toBe(404);
    const invalid = await t.submit('input', other.signHash(hash));
    expect([invalid.statusCode, invalid.json()]).toMatchObject([400, { code: 'INVALID_PREPARATION_SIGNATURE' }]);
    expect(t.key).toHaveBeenCalledWith(t.signer.partyId, 'original-sync');
    expect(t.execute).not.toHaveBeenCalled();
    t.key.mockResolvedValueOnce(undefined);
    expect((await t.submit('input', signature)).statusCode).toBe(409);
    expect(t.execute).not.toHaveBeenCalled();
    vi.spyOn(discovery, 'reconcileSwapRequests').mockRejectedValue(new Error('History unavailable'));
    t.execute.mockRejectedValueOnce(new Error('Timed out'));
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'pending', requestId: commandId });
    t.execute.mockImplementationOnce(async () => {
      const update = { input_withdrawal_update_id: 'withdraw-update' };
      await app.db.updateTable('swap_requests').set(update).where('input_allocation', '=', t.inputAllocation).execute();
      throw new Error('Response lost after commit');
    });
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'confirmed', requestId: commandId });
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'confirmed', requestId: commandId });
    const owner = { partyId: t.signer.partyId, publicKey: t.signer.publicKey };
    const execution = [expect.anything(), owner, snap.preparedTransaction, signature];
    expect(t.execute.mock.calls).toEqual([execution, execution]);
    expect((await t.prepare('input')).statusCode).toBe(409);
    expect((await t.prepare('output')).statusCode).toBe(200);
  });

  it('keeps an unobserved timeout pending until the original synchronizer passes the record time', async () => {
    const t = await setupSnapRecovery('snap-expiry');
    const original = (await t.prepare('output')).json<SwapRecoveryPreparation>();
    const expiresAt = new Date(Date.now() - 60000).toISOString();
    const update = { output_recovery_preparation: JSON.stringify({ ...original.snap, expiresAt, beginOffset: 10 }) };
    await app.db.updateTable('swap_requests').set(update).where('input_allocation', '=', t.inputAllocation).execute();
    const signature = t.signer.signHash(Buffer.from(original.snap.hash, 'base64'));
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    t.recorded.mockResolvedValue(true);
    const history = vi.spyOn(discovery, 'reconcileSwapRequests').mockRejectedValue(new Error('History unavailable'));
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    history.mockResolvedValue({ ...fixture.swapHistoryForTest, endOffset: 30, prunedThrough: 11 });
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    history.mockResolvedValue({ ...fixture.swapHistoryForTest, endOffset: 30, prunedThrough: 10 });
    t.lookup.mockResolvedValueOnce({});
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'expired' });
    expect(history).toHaveBeenCalledWith(app.db, true);
    expect(t.recorded).toHaveBeenCalledWith('original-sync', expiresAt);
    expect(t.execute).not.toHaveBeenCalled();
    t.recorded.mockImplementationOnce(async () => {
      expect((await t.prepare('output')).statusCode).toBe(200);
      return true;
    });
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    const next = (await t.prepare('output')).json<SwapRecoveryPreparation>();
    expect(next.commandId).toBe(original.commandId);
    expect(next.snap.hash).not.toBe(original.snap.hash);
    expect((await t.submit('output', signature)).statusCode).toBe(400);
    expect(t.execute).not.toHaveBeenCalled();
  });
});
