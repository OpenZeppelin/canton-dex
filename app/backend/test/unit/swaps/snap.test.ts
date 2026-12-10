import { randomBytes, randomUUID } from 'node:crypto';
import type { LiquidityRequestStatus, SnapSwapPreparation } from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { describe, expect, it, vi } from 'vitest';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { depositPoolId as poolId, mockDepositVenue } from '../../deposit-fixture.js';
import * as fixture from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const grantCid = 'access';

describe.skipIf(!hasDatabase)('Snap swap requests', () => {
  const app = useOnboardingApp();

  async function setupSnapSwap(subject: string) {
    const signer = await app.registerSigner(subject);
    const { config, lookup } = mockDepositVenue(signer.partyId);
    const factory = { allocationFactory: 'rules' };
    config.value.factories = { base: factory, quote: factory, lp: { allocationFactory: 'unavailable-lp' } };
    fixture.mockContractLookup(lookup, 'registry:Rules:Rules');
    const hash = randomBytes(32);
    const terms = fixture.createSwapTerms({ settlementDeadline: new Date(Date.now() + 300000).toISOString() });
    const path = `/v1/swap-requests/${terms.requestId}`;
    const prepare = (reviewed = terms, as = subject) =>
      app.request(as, 'PUT', path + '/prepare', { poolId, grantCid, terms: reviewed });
    const submit = (signature = signer.signHash(hash), as = subject) =>
      app.request(as, 'POST', path + '/submit?grantCid=' + grantCid, { signature });
    const status = () => app.request(subject, 'GET', path + '/status?grantCid=' + grantCid);
    const recordPair = (signed = terms) =>
      app.db.insertInto('swap_requests').values(fixture.createSwapRequestRow(signed, signer.partyId)).execute();
    const toStatus = (outcome: LiquidityRequestStatus['outcome']) => ({ requestId: terms.requestId, outcome });
    const ledger = fixture.mockSnapLedger(() => hash);
    return { signer, hash, terms, prepare, submit, status, recordPair, toStatus, ...ledger };
  }

  it.each([
    ['BaseToQuote', 'A'],
    ['QuoteToBase', 'B'],
  ] as const)('prepares %s with the reviewed terms and the trader’s %s holding', async (direction, inputHoldingCid) => {
    const subject = 'swap-snap-input-' + inputHoldingCid.toLowerCase();
    const t = await setupSnapSwap(subject);
    const authorization = await app.request(subject, 'GET', '/v1/swaps/authorization?poolId=' + poolId);
    expect(authorization.json()).toMatchObject({ wallet: 'snap', command: { partyId: t.signer.partyId } });
    const reviewed = { ...t.terms, direction };
    const response = await t.prepare(reviewed);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      outcome: 'prepared',
      poolId,
      requestId: t.terms.requestId,
      terms: reviewed,
      inputHoldingCid,
      command: { disclosedContracts: [grantCid, poolId, 'config', 'rules'].map((contractId) => ({ contractId })) },
    });
    const choiceArgument = { configCid: 'config', terms: reviewed, inputHoldingCid };
    expect(t.prepareSnap.mock.lastCall?.[2]).toMatchObject([
      { ExerciseCommand: { contractId: grantCid, choice: 'PoolAccess_RequestSwap', choiceArgument } },
    ]);
  });

  it('rejects a mismatched request ID and refuses to prepare without a single sufficient input holding', async () => {
    const t = await setupSnapSwap('swap-snap-no-input');
    expect((await t.prepare({ ...t.terms, requestId: randomUUID() })).statusCode).toBe(400);
    const account = { owner: t.signer.partyId, provider: null, id: '' };
    const holding = { account, instrumentId: { admin: 'issuer', id: 'A' }, amount: '1.5', locked: false };
    const holdings = ['first', 'second'].map((contractId) => ({ ...holding, contractId }));
    vi.spyOn(requestLedger, 'listTraderHoldings').mockResolvedValueOnce(holdings);
    expect((await t.prepare()).statusCode).toBe(409);
    expect(t.prepareSnap).not.toHaveBeenCalled();
    expect((await t.prepare()).json()).toMatchObject({ outcome: 'prepared', terms: t.terms, inputHoldingCid: 'A' });
  });

  it('returns a single preparation to concurrent tabs and refuses a subsequent change to the review', async () => {
    const t = await setupSnapSwap('swap-snap-tabs');
    const [first, second] = await Promise.all([t.prepare(), t.prepare()]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(first.json()).toMatchObject({ outcome: 'prepared', terms: t.terms });
    expect(second.json()).toEqual(first.json());
    expect((await t.prepare({ ...t.terms, minOut: '1.5' })).statusCode).toBe(409);
    expect((await t.prepare()).json()).toEqual(first.json());
  });

  it('allows only one review when concurrent tabs prepare conflicting terms under the same ID', async () => {
    const t = await setupSnapSwap('swap-snap-conflicting');
    const changed = { ...t.terms, amountIn: '3' };
    const [first, second] = await Promise.all([t.prepare(), t.prepare(changed)]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const winner = first.statusCode === 200 ? t.terms : changed;
    expect((await t.prepare(winner)).json()).toMatchObject({ outcome: 'prepared', terms: winner });
  });

  it.each(['before', 'after'] as const)(
    'matches signed terms when an external swap reuses the ID %s preparation',
    async (when) => {
      const t = await setupSnapSwap('swap-snap-collision-' + when);
      if (when === 'after') expect((await t.prepare()).json()).toMatchObject({ outcome: 'prepared' });
      const external = { ...t.terms, minOut: '0.5' };
      await t.recordPair(external);
      expect((await t.prepare()).statusCode).toBe(409);
      if (when === 'after') {
        expect((await t.prepare(external)).statusCode).toBe(409);
        expect((await t.status()).json()).toEqual(t.toStatus('pending'));
        expect((await t.submit()).statusCode).toBe(409);
      }
      vi.mocked(discovery.reconcileSwapRequests).mockImplementationOnce(async () => {
        await t.recordPair({ ...t.terms, amountIn: '2.0000000000' });
        return fixture.swapHistoryForTest;
      });
      expect((await t.prepare()).json()).toEqual(t.toStatus('confirmed'));
      if (when === 'after') {
        expect((await t.status()).json()).toEqual(t.toStatus('confirmed'));
        expect((await t.submit()).json()).toEqual(t.toStatus('confirmed'));
        expect(t.prepareSnap).toHaveBeenCalledOnce();
      } else expect(t.prepareSnap).not.toHaveBeenCalled();
      expect(t.execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['exact', '1', 200],
    ['conflicting', '0.5', 409],
  ] as const)('checks the %s pair indexed while Canton prepares the transaction', async (match, minOut, httpStatus) => {
    const t = await setupSnapSwap('swap-snap-index-' + match);
    t.prepareSnap.mockImplementationOnce(async () => {
      await t.recordPair({ ...t.terms, minOut });
      return { preparedTransaction: 'unclaimed', hash: t.hash.toString('base64') };
    });
    const result = await t.prepare();
    expect(result.statusCode, result.body).toBe(httpStatus);
    if (match === 'exact') expect(result.json()).toEqual(t.toStatus('confirmed'));
    const rows = app.db.selectFrom('swap_dispatches').select('request_id').where('request_id', '=', t.terms.requestId);
    expect(await rows.execute()).toEqual([]);
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('refuses a CIP-0103 owner on the Snap preparation route', async () => {
    const t = await setupSnapSwap('swap-snap-setup');
    const subject = 'swap-linked-remote';
    mockDepositVenue(await fixture.linkTrader(app, subject, poolId));
    expect((await t.prepare(t.terms, subject)).statusCode).toBe(403);
    expect(t.prepareSnap).not.toHaveBeenCalled();
  });

  it('requires the owner’s valid signature and retries the same transaction only on explicit submission', async () => {
    const t = await setupSnapSwap('swap-snap-submit');
    const saved = (await t.prepare()).json<SnapSwapPreparation>();
    expect(saved.outcome).toBe('prepared');
    const stranger = 'swap-snap-foreign';
    const foreignSignature = (await app.registerSigner(stranger)).signHash(t.hash);
    expect((await t.submit(foreignSignature)).statusCode).toBe(400);
    expect((await t.submit(foreignSignature, stranger)).statusCode).toBe(404);
    expect(t.execute).not.toHaveBeenCalled();
    const signature = t.signer.signHash(t.hash);
    t.execute.mockRejectedValueOnce(new Error('Connection refused before sending'));
    expect((await t.submit(signature)).json()).toEqual(t.toStatus('pending'));
    expect((await t.status()).json()).toEqual(t.toStatus('pending'));
    expect(t.execute).toHaveBeenCalledOnce();
    const retries = await Promise.all([t.submit(signature), t.submit(signature)]);
    expect(retries.map((response) => response.json<unknown>())).toEqual([t.toStatus('pending'), t.toStatus('pending')]);
    expect(t.prepareSnap).toHaveBeenCalledOnce();
    expect(t.prepareSnap.mock.calls[0]?.[5]).toBe(t.terms.requestId);
    const owner: unknown = expect.objectContaining({ partyId: t.signer.partyId, publicKey: t.signer.publicKey });
    const execution = [expect.anything(), owner, saved.snap.preparedTransaction, signature];
    expect(t.execute.mock.calls).toEqual([execution, execution, execution]);
    await t.recordPair();
    expect((await t.status()).json()).toEqual(t.toStatus('confirmed'));
    expect((await t.submit(signature)).json()).toEqual(t.toStatus('confirmed'));
    expect(t.execute).toHaveBeenCalledTimes(3);
  });

  it.each(['with', 'without'] as const)(
    'expires an ambiguous submission only after the synchronizer checkpoint, %s a conflicting pair',
    async (collision) => {
      const t = await setupSnapSwap('swap-snap-expiry-' + collision);
      const loadStatus = () => t.status().then((response) => [response.statusCode, response.json<unknown>()]);
      const saved = (await t.prepare()).json<SnapSwapPreparation>();
      expect(saved.outcome).toBe('prepared');
      t.execute.mockRejectedValue(new Error('Lost participant reply'));
      expect((await t.submit()).json()).toEqual(t.toStatus('pending'));
      if (collision === 'with') {
        await t.recordPair({ ...t.terms, minOut: '0.5' });
        expect((await t.prepare()).statusCode).toBe(409);
        expect((await t.submit()).statusCode).toBe(409);
      }
      expect(await loadStatus()).toEqual([200, t.toStatus('pending')]);
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(saved.snap.expiresAt) + 1);
      expect(await loadStatus()).toEqual([200, t.toStatus('pending')]);
      expect(t.recorded).toHaveBeenCalledWith('sync', saved.snap.expiresAt);
      if (collision === 'without') expect((await t.submit()).json()).toEqual(t.toStatus('pending'));
      t.recorded.mockResolvedValue(true);
      expect(await loadStatus()).toEqual([200, t.toStatus('expired')]);
      if (collision === 'without') expect((await t.submit()).json()).toEqual(t.toStatus('expired'));
      expect(t.execute).toHaveBeenCalledOnce();
    },
  );

  it('returns a conflict on explicit Canton rejection', async () => {
    const t = await setupSnapSwap('swap-snap-invalid-command');
    expect((await t.prepare()).json()).toMatchObject({ outcome: 'prepared' });
    t.execute.mockRejectedValue({ grpcCodeValue: grpcStatus.INVALID_ARGUMENT });
    expect((await t.submit()).statusCode).toBe(409);
    expect(t.execute).toHaveBeenCalledOnce();
  });

  it('refuses to sign after revocation and still confirms the owner’s committed pair', async () => {
    const t = await setupSnapSwap('swap-snap-revoked');
    expect((await t.prepare()).json()).toMatchObject({ outcome: 'prepared' });
    mockDepositVenue('new-grantee');
    expect((await t.submit()).statusCode).toBe(403);
    await t.recordPair();
    expect((await t.submit()).json()).toEqual(t.toStatus('confirmed'));
    expect(t.execute).not.toHaveBeenCalled();
  });
});
