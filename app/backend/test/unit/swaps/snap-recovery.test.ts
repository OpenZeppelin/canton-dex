import { randomBytes, randomUUID } from 'node:crypto';
import {
  ALLOCATION_WITHDRAW_CHOICE,
  toSwapRecoveryCommandId,
  type SnapSwapRecoveryPreparation,
  type SwapRecoveryQuery,
  type SwapTerms,
} from '@canton-dex/shared';
import { CryptoKeyFormat, SigningKeyUsage, v30_topology } from '@canton-network/core-ledger-proto';
import { describe, expect, it, vi } from 'vitest';
import * as interactive from '../../../src/canton/interactive-submission.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { mockDepositVenue } from '../../deposit-fixture.js';
import { createFakeLedger } from '../../ledger-fixture.js';
import { createSwapRequestRow } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('Snap swap recovery', () => {
  const app = useOnboardingApp();
  const path = '/v1/swap-requests/recovery';
  async function setupSnapRecovery(subject: string) {
    const signer = await app.registerSigner(subject);
    await app.db.deleteFrom('onboardings').where('id', '=', signer.id).execute();
    const terms: SwapTerms = {
      requestId: randomUUID(),
      direction: 'BaseToQuote',
      amountIn: '1',
      minOut: '2',
      settlementDeadline: '2020-01-01T00:00:00Z',
    };
    const row = createSwapRequestRow(terms, signer.partyId, subject);
    const { input_allocation: inputAllocation, output_allocation: outputAllocation } = row;
    await app.db
      .insertInto('swap_requests')
      .values({
        ...row,
        grant_id: 'revoked',
        created_at: '2019-12-31T23:00:00Z',
        synchronizer_id: 'original-sync',
      })
      .execute();
    vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(undefined);
    const { lookup } = mockDepositVenue('no-active-grant');
    lookup.mockImplementation(
      createFakeLedger({
        'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => ({
          created: {
            createdEvent: {
              contractId: body.contractId,
              templateId: 'registry:Allocation:Allocation',
              createdEventBlob: body.contractId + '-blob',
            },
          },
        }),
      }).api.post,
    );
    const prepareLedger = vi.spyOn(interactive, 'prepareSubmission').mockImplementation(() =>
      Promise.resolve({
        preparedTransaction: randomUUID(),
        hash: randomBytes(32).toString('base64'),
      }),
    );
    const grant = vi.spyOn(requestLedger, 'findRequestPool');
    const mapping = v30_topology.PartyToParticipant.create({
      party: signer.partyId,
      partySigningKeys: {
        threshold: 1,
        keys: [
          {
            format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO,
            publicKey: Buffer.from(signer.publicKey, 'base64'),
            usage: [SigningKeyUsage.PROTOCOL],
          },
        ],
      },
    });
    const key = vi.spyOn(topology, 'loadEffectiveParty').mockResolvedValue(mapping);
    const execute = vi.spyOn(requestLedger, 'executeRequest').mockResolvedValue(undefined);
    const recorded = vi.spyOn(requestLedger, 'hasRecordedAfter').mockResolvedValue(false);
    const prepare = (leg: SwapRecoveryQuery['leg'], as = subject) =>
      app.request(as, 'POST', path + '/prepare', { inputAllocation, leg });
    const submit = (leg: SwapRecoveryQuery['leg'], signature: string, as = subject) =>
      app.request(as, 'POST', path + '/submit?inputAllocation=' + inputAllocation + '&leg=' + leg, { signature });
    return { signer, inputAllocation, outputAllocation, prepareLedger, grant, key, execute, recorded, prepare, submit };
  }

  it.each(['input', 'output'] as const)(
    'prepares the %s leg for its original owner after losing access',
    async (leg) => {
      const t = await setupSnapRecovery(toSubject('snap-owner', leg));
      const stranger = toSubject('snap-other-owner', leg);
      await app.registerSigner(stranger);
      expect((await t.prepare(leg, stranger)).statusCode).toBe(404);
      const pair = await Promise.all([t.prepare(leg), t.prepare(leg)]);
      expect(pair.map((response) => response.statusCode)).toEqual([200, 200]);
      const result = pair[0].json<SnapSwapRecoveryPreparation>();
      expect(pair[1].json()).toEqual(result);
      const cid = leg === 'input' ? t.inputAllocation : t.outputAllocation;
      expect(result).toMatchObject({
        inputAllocation: t.inputAllocation,
        leg,
        synchronizerId: 'original-sync',
        commandId: await toSwapRecoveryCommandId(cid),
        disclosedContract: { contractId: cid },
      });
      expect(t.prepareLedger).toHaveBeenCalledWith(
        expect.anything(),
        { partyId: t.signer.partyId, synchronizerId: 'original-sync' },
        [
          {
            ExerciseCommand: {
              templateId: result.allocationInterfaceId,
              contractId: cid,
              choice: ALLOCATION_WITHDRAW_CHOICE,
              choiceArgument: {
                actors: [t.signer.partyId],
                extraArgs: { context: { values: {} }, meta: { values: {} } },
              },
            },
          },
        ],
        [result.disclosedContract],
        expect.any(String),
        result.commandId,
      );
      expect(t.grant).not.toHaveBeenCalled();
    },
  );

  it('verifies the owner and the saved leg hash before execution and confirms a lost reply from ledger evidence', async () => {
    const t = await setupSnapRecovery('snap-returned');
    const other = await app.registerSigner('snap-wrong-key');
    const { snap, commandId } = (await t.prepare('input')).json<SnapSwapRecoveryPreparation>();
    const hash = Buffer.from(snap.hash, 'base64');
    const signature = t.signer.signHash(hash);
    expect((await t.submit('input', signature, 'snap-wrong-key')).statusCode).toBe(404);
    expect((await t.submit('output', signature)).statusCode).toBe(404);
    const invalid = await t.submit('input', other.signHash(hash));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ code: 'INVALID_PREPARATION_SIGNATURE' });
    expect(t.key).toHaveBeenCalledWith(t.signer.partyId, 'original-sync');
    expect(t.execute).not.toHaveBeenCalled();
    t.key.mockResolvedValueOnce(undefined);
    expect((await t.submit('input', signature)).statusCode).toBe(409);
    expect(t.execute).not.toHaveBeenCalled();
    t.execute.mockRejectedValueOnce(new Error('Timed out'));
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'pending', requestId: commandId });
    t.execute.mockImplementationOnce(async () => {
      await app.db
        .updateTable('swap_requests')
        .set({ input_withdrawal_update_id: 'withdraw-update' })
        .where('input_allocation', '=', t.inputAllocation)
        .execute();
      throw new Error('Response lost after commit');
    });
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'confirmed', requestId: commandId });
    expect((await t.submit('input', signature)).json()).toEqual({ outcome: 'confirmed', requestId: commandId });
    const execution = [
      expect.anything(),
      expect.objectContaining({
        partyId: t.signer.partyId,
        publicKey: t.signer.publicKey,
        synchronizerId: 'original-sync',
      }),
      snap.preparedTransaction,
      signature,
    ];
    expect(t.execute.mock.calls).toEqual([execution, execution]);
    expect((await t.prepare('input')).statusCode).toBe(409);
    expect((await t.prepare('output')).statusCode).toBe(200);
  });

  it('keeps an unobserved timeout pending until the original synchronizer passes the record time', async () => {
    const t = await setupSnapRecovery('snap-expiry');
    const original = (await t.prepare('output')).json<SnapSwapRecoveryPreparation>();
    const expiresAt = new Date(Date.now() - 60000).toISOString();
    await app.db
      .updateTable('swap_requests')
      .set({
        output_recovery_preparation: JSON.stringify({ ...original.snap, expiresAt }),
      })
      .where('input_allocation', '=', t.inputAllocation)
      .execute();
    const signature = t.signer.signHash(Buffer.from(original.snap.hash, 'base64'));
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    t.recorded.mockResolvedValue(true);
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'expired' });
    expect(t.recorded).toHaveBeenCalledWith('original-sync', expiresAt);
    expect(t.execute).not.toHaveBeenCalled();
    t.recorded.mockImplementationOnce(async () => {
      expect((await t.prepare('output')).statusCode).toBe(200);
      return true;
    });
    expect((await t.submit('output', signature)).json()).toEqual({ requestId: original.commandId, outcome: 'pending' });
    const next = (await t.prepare('output')).json<SnapSwapRecoveryPreparation>();
    expect(next.commandId).toBe(original.commandId);
    expect(next.snap.hash).not.toBe(original.snap.hash);
    expect((await t.submit('output', signature)).statusCode).toBe(400);
    expect(t.execute).not.toHaveBeenCalled();
  });
});
