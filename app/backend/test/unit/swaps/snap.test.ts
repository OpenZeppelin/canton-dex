import { randomBytes, randomUUID } from 'node:crypto';
import type { SnapSwapPreparation, SwapTerms } from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { describe, expect, it, vi } from 'vitest';
import * as interactive from '../../../src/canton/interactive-submission.js';
import { requestLedger } from '../../../src/liquidity-requests/request-ledger.js';
import * as discovery from '../../../src/swaps/discovery.js';
import { depositPoolId, mockDepositVenue } from '../../deposit-fixture.js';
import { createSwapRequestRow } from '../../swap-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const grantCid = 'access';
const poolId = depositPoolId;

describe.skipIf(!hasDatabase)('Snap swap requests', () => {
  const app = useOnboardingApp();

  async function setupSnapSwap(subject: string) {
    const signer = await app.registerSigner(subject);
    const { config, lookup } = mockDepositVenue(signer.partyId);
    config.value.factories = {
      base: { allocationFactory: 'rules' },
      quote: { allocationFactory: 'rules' },
      lp: { allocationFactory: 'unavailable-lp' },
    };
    lookup.mockResolvedValue({
      created: {
        createdEvent: {
          contractId: 'rules',
          templateId: 'registry:Rules:Rules',
          createdEventBlob: 'rules-blob',
          createArgument: { config: { maxTTL: { microseconds: '600000000' } } },
        },
      },
    });
    const holdings = vi.spyOn(requestLedger, 'listTraderHoldings');
    const hash = randomBytes(32);
    const prepareSnap = vi.spyOn(interactive, 'prepareSubmission').mockImplementation(() =>
      Promise.resolve({
        preparedTransaction: randomUUID(),
        hash: hash.toString('base64'),
      }),
    );
    const execute = vi.spyOn(requestLedger, 'executeRequest').mockResolvedValue(undefined);
    const recorded = vi.spyOn(requestLedger, 'isRecordTimePast').mockResolvedValue(false);
    vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(undefined);
    const requestId = randomUUID();
    const terms: SwapTerms = {
      requestId,
      direction: 'BaseToQuote',
      amountIn: '2',
      minOut: '1',
      settlementDeadline: new Date(Date.now() + 300000).toISOString(),
    };
    const path = `/v1/swap-requests/${requestId}`;
    const prepare = (reviewed = terms, as = subject) =>
      app.request(as, 'PUT', path + '/prepare', { poolId, grantCid, terms: reviewed });
    const submit = (signature = signer.signHash(hash), as = subject) =>
      app.request(as, 'POST', path + '/submit?grantCid=' + grantCid, { signature });
    const status = () => app.request(subject, 'GET', path + '/status?grantCid=' + grantCid);
    const recordPair = (signed = terms) =>
      app.db.insertInto('swap_requests').values(createSwapRequestRow(signed, signer.partyId)).execute();
    return { signer, hash, terms, prepare, submit, status, recordPair, holdings, prepareSnap, execute, recorded };
  }

  it.each([
    ['BaseToQuote', 'A'],
    ['QuoteToBase', 'B'],
  ] as const)('prepares %s with the reviewed terms and the trader’s %s holding', async (direction, inputHoldingCid) => {
    const subject = 'swap-snap-input-' + inputHoldingCid.toLowerCase();
    const { signer, terms, prepare, prepareSnap } = await setupSnapSwap(subject);
    const authorization = await app.request(subject, 'GET', '/v1/swaps/authorization?poolId=' + poolId);
    expect(authorization.json()).toMatchObject({ wallet: 'snap', command: { partyId: signer.partyId } });
    const reviewed = { ...terms, direction };
    const response = await prepare(reviewed);
    expect(response.statusCode).toBe(200);
    const saved = response.json<SnapSwapPreparation>();
    expect(saved).toMatchObject({
      outcome: 'prepared',
      poolId,
      requestId: terms.requestId,
      terms: reviewed,
      inputHoldingCid,
    });
    expect(saved.command.disclosedContracts.map(({ contractId }) => contractId)).toEqual([
      grantCid,
      poolId,
      'config',
      'rules',
    ]);
    expect(prepareSnap.mock.lastCall?.[2]).toMatchObject([
      {
        ExerciseCommand: {
          contractId: grantCid,
          choice: 'PoolAccess_RequestSwap',
          choiceArgument: { configCid: 'config', terms: reviewed, inputHoldingCid },
        },
      },
    ]);
  });

  it('rejects a mismatched request ID and refuses to prepare without a single sufficient input holding', async () => {
    const { prepare, signer, terms, holdings, prepareSnap } = await setupSnapSwap('swap-snap-no-input');
    expect((await prepare({ ...terms, requestId: randomUUID() })).statusCode).toBe(400);
    const partial = {
      account: { owner: signer.partyId, provider: null, id: '' },
      instrumentId: { admin: 'issuer', id: 'A' },
      amount: '1.5',
      locked: false,
    };
    holdings.mockResolvedValueOnce([
      { ...partial, contractId: 'first' },
      { ...partial, contractId: 'second' },
    ]);
    expect((await prepare()).statusCode).toBe(409);
    expect(prepareSnap).not.toHaveBeenCalled();
    expect((await prepare()).json()).toMatchObject({ outcome: 'prepared', terms, inputHoldingCid: 'A' });
  });

  it('returns a single preparation to concurrent tabs and refuses a subsequent change to the review', async () => {
    const { prepare, terms } = await setupSnapSwap('swap-snap-tabs');
    const [first, second] = await Promise.all([prepare(), prepare()]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(first.json()).toMatchObject({ outcome: 'prepared', terms });
    expect(second.json()).toEqual(first.json());
    expect((await prepare({ ...terms, minOut: '1.5' })).statusCode).toBe(409);
    expect((await prepare()).json()).toEqual(first.json());
  });

  it('allows only one review when concurrent tabs prepare conflicting terms under the same ID', async () => {
    const { prepare, terms } = await setupSnapSwap('swap-snap-conflicting');
    const changed = { ...terms, amountIn: '3' };
    const [first, second] = await Promise.all([prepare(), prepare(changed)]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    const winner = first.statusCode === 200 ? terms : changed;
    expect((await prepare(winner)).json()).toMatchObject({ outcome: 'prepared', terms: winner });
  });

  it.each(['before', 'after'] as const)(
    'matches signed terms when an external swap reuses the ID %s preparation',
    async (when) => {
      const { prepare, submit, status, terms, recordPair, execute, prepareSnap } = await setupSnapSwap(
        'swap-snap-collision-' + when,
      );
      if (when === 'after') expect((await prepare()).json()).toMatchObject({ outcome: 'prepared' });
      const external = { ...terms, minOut: '0.5' };
      await recordPair(external);
      const conflict = await prepare();
      expect(conflict.statusCode, conflict.body).toBe(409);
      if (when === 'after') {
        expect((await prepare(external)).statusCode).toBe(409);
        expect((await status()).json()).toEqual({ requestId: terms.requestId, outcome: 'pending' });
        expect((await submit()).statusCode).toBe(409);
      }

      vi.mocked(discovery.reconcileSwapRequests).mockImplementationOnce(async () => {
        await recordPair({ ...terms, amountIn: '2.0000000000' });
      });
      const exact = { requestId: terms.requestId, outcome: 'confirmed' };
      expect((await prepare()).json()).toEqual(exact);
      if (when === 'after') {
        expect((await status()).json()).toEqual(exact);
        expect((await submit()).json()).toEqual(exact);
      }
      if (when === 'after') expect(prepareSnap).toHaveBeenCalledOnce();
      else expect(prepareSnap).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['exact', '1', 200],
    ['conflicting', '0.5', 409],
  ] as const)('checks the %s pair indexed while Canton prepares the transaction', async (match, minOut, httpStatus) => {
    const { terms, prepare, prepareSnap, recordPair, hash, execute } = await setupSnapSwap('swap-snap-index-' + match);
    prepareSnap.mockImplementationOnce(async () => {
      await recordPair({ ...terms, minOut });
      return { preparedTransaction: 'unclaimed', hash: hash.toString('base64') };
    });
    const result = await prepare();
    expect(result.statusCode, result.body).toBe(httpStatus);
    if (match === 'exact') expect(result.json()).toEqual({ requestId: terms.requestId, outcome: 'confirmed' });
    expect(
      await app.db
        .selectFrom('swap_dispatches')
        .select('request_id')
        .where('request_id', '=', terms.requestId)
        .execute(),
    ).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses a CIP-0103 owner on the Snap preparation route', async () => {
    const { prepare, terms, prepareSnap } = await setupSnapSwap('swap-snap-setup');
    const subject = 'swap-linked-remote';
    const partyId = await app.linkTrader(subject, poolId);
    mockDepositVenue(partyId);
    const response = await prepare(terms, subject);
    expect(response.statusCode).toBe(403);
    expect(prepareSnap).not.toHaveBeenCalled();
  });

  it('requires the owner’s valid signature and retries the same transaction only on explicit submission', async () => {
    const { prepare, submit, status, hash, signer, execute, prepareSnap, terms, recordPair } =
      await setupSnapSwap('swap-snap-submit');
    const saved = (await prepare()).json<SnapSwapPreparation>();
    expect(saved.outcome).toBe('prepared');
    const other = 'swap-snap-foreign';
    const stranger = await app.registerSigner(other);
    const foreignSignature = stranger.signHash(hash);
    expect((await submit(foreignSignature)).statusCode).toBe(400);
    expect((await submit(foreignSignature, other)).statusCode).toBe(404);
    expect(execute).not.toHaveBeenCalled();
    const signature = signer.signHash(hash);
    execute.mockRejectedValueOnce(new Error('Connection refused before sending'));
    const pending = { requestId: terms.requestId, outcome: 'pending' };
    expect((await submit(signature)).json()).toEqual(pending);
    expect((await status()).json()).toEqual(pending);
    expect(execute).toHaveBeenCalledOnce();

    const [first, second] = await Promise.all([submit(signature), submit(signature)]);
    expect(first.json()).toEqual(pending);
    expect(second.json()).toEqual(pending);
    expect(prepareSnap).toHaveBeenCalledOnce();
    expect(prepareSnap.mock.calls[0]?.[5]).toBe(terms.requestId);
    expect(execute.mock.calls.map(([, , transaction, signed]) => [transaction, signed])).toEqual(
      Array(3).fill([saved.snap.preparedTransaction, signature]),
    );

    await recordPair();
    const confirmed = { requestId: terms.requestId, outcome: 'confirmed' };
    expect((await status()).json()).toEqual(confirmed);
    expect((await submit(signature)).json()).toEqual(confirmed);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it.each(['with', 'without'] as const)(
    'expires an ambiguous submission only after the synchronizer checkpoint, %s a conflicting pair',
    async (collision) => {
      const { prepare, submit, status, execute, recorded, recordPair, terms } = await setupSnapSwap(
        'swap-snap-expiry-' + collision,
      );
      const saved = (await prepare()).json<SnapSwapPreparation>();
      expect(saved.outcome).toBe('prepared');
      execute.mockRejectedValue(new Error('Lost participant reply'));
      const pending = { requestId: terms.requestId, outcome: 'pending' };
      const expired = { requestId: terms.requestId, outcome: 'expired' };
      expect((await submit()).json()).toEqual(pending);
      if (collision === 'with') {
        await recordPair({ ...terms, minOut: '0.5' });
        expect((await prepare()).statusCode).toBe(409);
        expect((await submit()).statusCode).toBe(409);
      }
      const beforeDeadline = await status();
      expect(beforeDeadline.statusCode, beforeDeadline.body).toBe(200);
      expect(beforeDeadline.json()).toEqual(pending);
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(saved.snap.expiresAt) + 1);
      const beforeCheckpoint = await status();
      expect(beforeCheckpoint.statusCode).toBe(200);
      expect(beforeCheckpoint.json()).toEqual(pending);
      expect(recorded).toHaveBeenCalledWith('sync', saved.snap.expiresAt);
      if (collision === 'without') expect((await submit()).json()).toEqual(pending);
      recorded.mockResolvedValue(true);
      const afterCheckpoint = await status();
      expect(afterCheckpoint.statusCode).toBe(200);
      expect(afterCheckpoint.json()).toEqual(expired);
      if (collision === 'without') expect((await submit()).json()).toEqual(expired);
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it('returns a conflict on explicit Canton rejection', async () => {
    const { prepare, submit, execute } = await setupSnapSwap('swap-snap-invalid-command');
    expect((await prepare()).json()).toMatchObject({ outcome: 'prepared' });
    execute.mockRejectedValue({ grpcCodeValue: grpcStatus.INVALID_ARGUMENT });
    expect((await submit()).statusCode).toBe(409);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('refuses to sign after revocation and still confirms the owner’s committed pair', async () => {
    const { prepare, submit, execute, recordPair, terms } = await setupSnapSwap('swap-snap-revoked');
    expect((await prepare()).json()).toMatchObject({ outcome: 'prepared' });
    mockDepositVenue('new-grantee');
    expect((await submit()).statusCode).toBe(403);
    await recordPair();
    expect((await submit()).json()).toEqual({ requestId: terms.requestId, outcome: 'confirmed' });
    expect(execute).not.toHaveBeenCalled();
  });
});
