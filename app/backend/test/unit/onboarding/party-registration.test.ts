import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Onboarding, PartyChallenge } from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../../../src/platform/errors.js';
import { APPROVE, createGrantFor, hasDatabase, toSubject, useOnboardingApp } from './harness.js';

describe.skipIf(!hasDatabase)('party registration', () => {
  const t = useOnboardingApp();
  const { parties, ledger, request, approveSigner } = t;

  it('discards the pending challenge across sessions and preserves a newer or verified party', async () => {
    const trader = 'discarding-ping-trader';
    const { id } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    const route = `/v1/onboardings/${id}/party`;
    const partyId = 'gateway::discarding-participant-namespace';
    const challenge = () => request(trader, 'POST', `${route}/challenge`, { partyId });
    const discard = (preparationId: string) => request(trader, 'POST', `${route}/discard`, { preparationId });
    const confirm = (preparationId: string) => request(trader, 'POST', `${route}/confirm`, { preparationId });
    const first = (await challenge()).json<PartyChallenge>();
    expect(
      (await request('other-trader', 'POST', `${route}/discard`, { preparationId: first.preparationId })).statusCode,
    ).toBe(404);

    const scanning = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<boolean>();
    ledger.hasPing.mockImplementationOnce(() => {
      scanning.resolve(undefined);
      return release.promise;
    });
    const confirming = confirm(first.preparationId);
    try {
      await Promise.race([scanning.promise, confirming]);
      expect((await discard(first.preparationId)).json<Onboarding>()).toMatchObject({
        pendingPartyChallenge: null,
        verifiedPartyId: null,
        review: { decision: 'APPROVED' },
      });
    } finally {
      release.resolve(true);
    }
    expect((await confirming).json()).toMatchObject({ code: 'PARTY_CHALLENGE_REPLACED' });
    expect((await request(trader, 'GET', '/v1/onboardings/mine')).json<Onboarding>().pendingPartyChallenge).toBeNull();

    const next = (await challenge()).json<PartyChallenge>();
    expect(next.preparationId).not.toBe(first.preparationId);
    expect((await discard(first.preparationId)).json<Onboarding>().pendingPartyChallenge).toEqual(next);

    ledger.hasPing.mockResolvedValue(true);
    ledger.issue.mockResolvedValue({
      updateId: 'pool-grants',
      grants: [{ poolId: 'operator-pool', contractId: 'access', issuer: 'dvv' }],
    });
    expect((await confirm(next.preparationId)).json<Onboarding>().verifiedPartyId).toBe(partyId);
    expect((await discard(next.preparationId)).json<Onboarding>()).toMatchObject({
      pendingPartyChallenge: null,
      verifiedPartyId: partyId,
    });
  });

  it('rechecks remote compatibility after Ping and binds the remote Party ID only after it passes', async () => {
    const trader = 'remote-ping-trader';
    const { id, accountId } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    const partyId = 'remote::participant-namespace';
    const route = `/v1/onboardings/${id}/party`;
    const loadBinding = () =>
      t.db
        .selectFrom('accounts')
        .select(['party_id', 'party_is_remote'])
        .where('id', '=', accountId)
        .executeTakeFirst();
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    const challenge = await request(trader, 'POST', `${route}/challenge`, { partyId });
    expect(challenge.statusCode).toBe(200);
    expect(ledger.admitParty).toHaveBeenCalledExactlyOnceWith(
      { partyId, operator: 'operator', beginOffset: 100 },
      APPROVE.approvedPoolIds,
    );
    const { preparationId } = challenge.json<PartyChallenge>();
    const confirm = () => request(trader, 'POST', `${route}/confirm`, { preparationId });

    ledger.hasPing.mockResolvedValueOnce(false).mockResolvedValue(true);
    expect((await confirm()).json()).toMatchObject({ code: 'PARTY_PROOF_PENDING' });
    expect(ledger.admitParty).toHaveBeenCalledOnce();
    ledger.admitParty
      .mockRejectedValueOnce(new HttpError(409, 'Vetting expired', 'PARTY_PACKAGES_MISSING'))
      .mockResolvedValue({ synchronizerId: 'sync', hosting: 'remote' });
    expect((await confirm()).json()).toMatchObject({ code: 'PARTY_PACKAGES_MISSING' });
    expect(await loadBinding()).toEqual({ party_id: null, party_is_remote: false });
    expect(ledger.issue).not.toHaveBeenCalled();

    ledger.issue.mockResolvedValue({
      updateId: 'pool-grants',
      grants: [{ poolId: 'operator-pool', contractId: 'remote-access', issuer: 'dvv' }],
    });
    expect((await confirm()).json()).toMatchObject({ status: 'COMPLETED', verifiedPartyId: partyId });
    expect(await loadBinding()).toEqual({ party_id: partyId, party_is_remote: true });
    expect(parties.enableUser).not.toHaveBeenCalled();
    expect(parties.allocate).not.toHaveBeenCalled();
  });

  it('replaces an unexpired challenge when the synchronizer changes', async () => {
    const trader = 'moving-synchronizer-trader';
    const { id } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    const partyId = 'remote::participant-namespace';
    const challenge = () => request(trader, 'POST', `/v1/onboardings/${id}/party/challenge`, { partyId });
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    const first = (await challenge()).json<PartyChallenge>();
    ledger.admitParty
      .mockRejectedValueOnce(new HttpError(409, 'Synchronizer changed', 'PARTY_CHALLENGE_REPLACED'))
      .mockResolvedValue({ synchronizerId: 'new-sync', hosting: 'remote' });
    const replacement = (await challenge()).json<PartyChallenge>();
    expect(replacement).toMatchObject({ partyId, synchronizerId: 'new-sync' });
    expect(replacement.preparationId).not.toBe(first.preparationId);
  });

  it('reopens the review when a pool approved for a remote party is no longer available', async () => {
    const trader = 'stale-remote-review-trader';
    const { id } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    ledger.admitParty.mockRejectedValueOnce(new HttpError(409, 'Review stale', 'REVIEW_AUTHORITY_CHANGED'));
    const challenge = await request(trader, 'POST', `/v1/onboardings/${id}/party/challenge`, {
      partyId: 'remote::participant-namespace',
    });
    expect(challenge.json()).toMatchObject({ code: 'REVIEW_AUTHORITY_CHANGED' });
    expect((await request(trader, 'GET', '/v1/onboardings/mine')).json()).toMatchObject({ review: null });
  });

  it('resumes the saved Ping preparation and rejects a late confirmation after renewing it for the same party', async () => {
    const trader = 'renewing-ping-trader';
    const { id } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    const partyId = 'gateway::participant-namespace';
    const route = `/v1/onboardings/${id}/party`;
    const challenge = () => request(trader, 'POST', `${route}/challenge`, { partyId });
    const confirm = (preparationId: string) => request(trader, 'POST', `${route}/confirm`, { preparationId });
    const first = (await challenge()).json<PartyChallenge>();
    expect(first.partyId).toBe(partyId);
    expect(first.preparationId).toBeTypeOf('string');
    expect((await challenge()).json<PartyChallenge>()).toEqual(first);
    expect((await request(trader, 'GET', '/v1/onboardings/mine')).json<Onboarding>().pendingPartyChallenge).toEqual(
      first,
    );
    const operatorApplications = (await request('operator', 'GET', '/v1/admin/onboardings')).json<Onboarding[]>();
    expect(operatorApplications.find((application) => application.id === id)?.pendingPartyChallenge).toBeNull();

    const scanning = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<boolean>();
    ledger.hasPing.mockImplementationOnce(() => {
      scanning.resolve(undefined);
      return release.promise;
    });
    const late = confirm(first.preparationId);
    let next: PartyChallenge;
    try {
      await Promise.race([scanning.promise, late]);
      expect(ledger.hasPing).toHaveBeenCalledWith(
        expect.objectContaining({ nonce: first.challenge, expiresAt: first.expiresAt }),
      );
      await t.db
        .updateTable('onboardings')
        .set({ preparation_expires_at: '2000-01-01T00:00:00.000Z' })
        .where('id', '=', id)
        .execute();
      next = (await challenge()).json<PartyChallenge>();
    } finally {
      release.resolve(true);
    }
    expect(next.preparationId).not.toBe(first.preparationId);
    expect(next.challenge).not.toBe(first.challenge);
    expect((await late).json()).toMatchObject({ code: 'PARTY_CHALLENGE_REPLACED' });
    expect((await request(trader, 'GET', '/v1/me')).json()).toMatchObject({ partyId: null });
    expect(ledger.issue).not.toHaveBeenCalled();

    ledger.hasPing.mockResolvedValue(true);
    ledger.issue.mockResolvedValue({
      updateId: 'pool-grants',
      grants: [{ poolId: 'operator-pool', contractId: 'access', issuer: 'dvv' }],
    });
    expect((await confirm(next.preparationId)).json<Onboarding>()).toMatchObject({
      status: 'COMPLETED',
      pendingPartyChallenge: null,
      verifiedPartyId: partyId,
      ledgerSteps: [{ poolId: 'operator-pool', updateId: 'pool-grants' }],
    });
  });

  it('keeps a confirmed party when reopening the review loses a race to its Ping', async () => {
    const trader = 'handover-ping-trader';
    const { id } = await t.apply(trader);
    expect((await t.review('operator', id, APPROVE)).statusCode).toBe(200);
    const route = `/v1/onboardings/${id}/party`;
    const challenge = (partyId: string) => request(trader, 'POST', `${route}/challenge`, { partyId });
    const partyId = 'gateway::first';
    ledger.loadPingContext.mockResolvedValueOnce({ operator: 'operator', beginOffset: 100 });
    const { preparationId } = (await challenge(partyId)).json<PartyChallenge>();

    ledger.loadPingContext.mockResolvedValueOnce({ operator: 'successor', beginOffset: 101 });
    const checkingHandover = Promise.withResolvers<undefined>();
    const releaseHandover = Promise.withResolvers<boolean>();
    ledger.isReviewTransferred.mockImplementationOnce(() => {
      checkingHandover.resolve(undefined);
      return releaseHandover.promise;
    });
    const replacing = challenge('gateway::second');
    try {
      await Promise.race([checkingHandover.promise, replacing]);
      ledger.hasPing.mockResolvedValue(true);
      ledger.issue.mockResolvedValue({
        updateId: 'pool-grants',
        grants: [{ poolId: 'operator-pool', contractId: 'access', issuer: 'dvv' }],
      });
      const confirmed = await request(trader, 'POST', `${route}/confirm`, { preparationId });
      expect(confirmed.json<Onboarding>().status).toBe('COMPLETED');
    } finally {
      releaseHandover.resolve(true);
    }
    const replaced = await replacing;
    expect(replaced.statusCode).toBe(409);
    expect(replaced.json()).toMatchObject({ code: 'PARTY_CHALLENGE_REPLACED' });
    expect((await request(trader, 'GET', '/v1/onboardings/mine')).json<Onboarding>()).toMatchObject({
      status: 'COMPLETED',
      verifiedPartyId: partyId,
      review: { decision: 'APPROVED' },
    });
  });

  it('releases rejected preparations but preserves an ambiguous signature until its owner explicitly retries', async () => {
    const { loadOwnOnboarding, prepare, submit, retry } = await approveSigner('retry-trader');
    const first = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.isRegistered.mockResolvedValue(false);
    const denied = new HttpError(403, 'Party allocation limit reached', 'PARTY_ALLOCATION_LIMIT');
    parties.allocate.mockRejectedValueOnce(denied);
    const blocked = { status: 'PARTY_REJECTED', party: { registrationBlock: 'PARTY_ALLOCATION_LIMIT' } };
    expect((await submit(first)).json<Onboarding>()).toMatchObject(blocked);
    expect((await loadOwnOnboarding()).json<Onboarding>()).toMatchObject(blocked);
    expect(parties.allocate).toHaveBeenCalledOnce();

    const nextParty = (await prepare()).json<Onboarding>().party;
    expect(nextParty?.registrationBlock).toBeUndefined();
    const next = nextParty?.preparationId;
    expect(next).toBeTypeOf('string');
    expect(next).not.toBe(first);
    expect((await submit(first)).statusCode).toBe(409);
    parties.allocate.mockRejectedValueOnce(new Error('Response lost'));
    expect((await submit(next)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect((await loadOwnOnboarding()).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect(parties.allocate).toHaveBeenCalledTimes(2);
    parties.isRegistered.mockRejectedValueOnce(
      new HttpError(503, 'Package vetting is pending', 'PARTY_ALLOCATION_UNCONFIRMED'),
    );
    expect((await retry(next)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect(parties.allocate).toHaveBeenCalledTimes(2);
    parties.allocate.mockRejectedValueOnce(denied);
    expect((await retry(next)).json<Onboarding>()).toMatchObject({
      status: 'PARTY_UNRESOLVED',
      party: { preparationId: next },
    });
    expect(parties.allocate.mock.calls[2]?.[2]).toBe(parties.allocate.mock.calls[1]?.[2]);
    parties.isRegistered.mockRejectedValueOnce(new HttpError(409, 'Wallet topology differs', 'PARTY_TOPOLOGY_CHANGED'));
    expect((await loadOwnOnboarding()).json<Onboarding>().status).toBe('PARTY_CONFLICT');
    expect((await loadOwnOnboarding()).json<Onboarding>().status).toBe('PARTY_CONFLICT');
    expect(parties.allocate).toHaveBeenCalledTimes(3);
    expect(ledger.issue).not.toHaveBeenCalled();
  });

  it('serves profiles while eight simultaneous allocations are waiting on Canton', async () => {
    const count = 8; // The application database pool has eight connections.
    const submitters = [];
    for (let i = 0; i < count; i++) {
      const signer = await approveSigner(`slow-trader-${String(i)}`);
      const id = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      submitters.push(() => signer.submit(id));
    }
    const blocked = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    parties.isRegistered.mockResolvedValue(false);
    parties.allocate.mockImplementation(async () => {
      if (parties.allocate.mock.calls.length === count) blocked.resolve(undefined);
      await release.promise;
      throw new HttpError(403, 'Allocation was denied', 'PARTY_ALLOCATION_REJECTED');
    });
    const submitted = Promise.all(submitters.map((submit) => submit()));
    try {
      expect(await Promise.race([blocked.promise.then(() => true), delay(2000, false, { ref: false })])).toBe(true);
      const profile = await Promise.race([request('other-trader', 'GET', '/v1/me'), delay(2000, null, { ref: false })]);
      expect(profile?.statusCode).toBe(200);
    } finally {
      release.resolve(undefined);
      await submitted;
    }
  });

  describe('preparing a party', () => {
    it('refuses to prepare before the venue has reviewed the application', async () => {
      const onboarding = await t.apply('unreviewed-trader');
      const response = await request('unreviewed-trader', 'POST', `/v1/onboardings/${onboarding.id}/party/prepare`, {
        publicKey: 'AAAA',
      });
      expect(response.statusCode).toBe(409);
      expect(parties.enableUser).not.toHaveBeenCalled();
      expect(parties.prepare).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
      ['a missing key', {}],
      ['a blank key', { publicKey: ' ' }],
      ['a key of 201 characters', { publicKey: 'A'.repeat(201) }],
      ['a key that is not text', { publicKey: 42 }],
      ['an unknown field', { publicKey: 'AAAA', keyIndex: 0 }],
    ])('rejects %s before calling Canton', async (_case, body) => {
      const trader = `prepare-body-${String(_case.length)}-${_case.slice(-8).replaceAll(' ', '-').toLowerCase()}`;
      const { id } = await approveSigner(trader);
      const response = await request(trader, 'POST', `/v1/onboardings/${id}/party/prepare`, body as object);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(parties.prepare).not.toHaveBeenCalled();
    });

    it('answers 404 for an unknown onboarding or one that belongs to another trader', async () => {
      const { id } = await approveSigner('prepare-owner');
      const body = { publicKey: 'AAAA' };
      const unknown = '00000000-0000-4000-8000-000000000000';
      expect(
        (await request('prepare-owner', 'POST', `/v1/onboardings/${unknown}/party/prepare`, body)).statusCode,
      ).toBe(404);
      expect((await request('prepare-intruder', 'POST', `/v1/onboardings/${id}/party/prepare`, body)).statusCode).toBe(
        404,
      );
      expect(
        (await request('prepare-owner', 'POST', '/v1/onboardings/not-a-uuid/party/prepare', body)).statusCode,
      ).toBe(400);
      expect(parties.prepare).not.toHaveBeenCalled();
    });

    it('creates the Ledger API user, asks Canton once for the approved name and key, and returns the same preparation again', async () => {
      const signer = await approveSigner('prepare-once-trader');
      const first = (await signer.prepare()).json<Onboarding>();
      expect(first.status).toBe('AWAITING_PARTY');
      expect(first.party).toEqual({
        partyId: signer.partyId,
        publicKey: signer.publicKey,
        publicKeyFingerprint: 'signing-key',
        multiHash: expect.any(String) as string,
        topologyTransactions: ['dG9wb2xvZ3k='],
        participantId: 'participant',
        synchronizerId: 'sync',
        preparationId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        expiresAt: expect.any(String) as string,
        status: 'PREPARED',
      });
      const lifetime = Date.parse(first.party?.expiresAt ?? '') - Date.now();
      expect(lifetime).toBeGreaterThan(9 * 60_000);
      expect(lifetime).toBeLessThanOrEqual(10 * 60_000);
      expect(parties.enableUser).toHaveBeenCalledOnce();
      expect(parties.prepare).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accessToken: expect.any(String) as string }),
        'dex_prepare_once_trader',
        signer.publicKey,
      );
      expect((await signer.prepare()).json()).toEqual(first);
      expect(parties.prepare).toHaveBeenCalledOnce();
    });

    it('uses the suggested name when the operator approved without one', async () => {
      const onboarding = await t.apply('suggested-name-trader');
      await t.review('operator', onboarding.id, {
        decision: 'APPROVED',
        approvedPoolIds: ['operator-pool'],
        partyHint: null,
      });
      parties.prepare.mockRejectedValue(new Error('stop after the call'));
      await request('suggested-name-trader', 'POST', `/v1/onboardings/${onboarding.id}/party/prepare`, {
        publicKey: 'AAAA',
      });
      expect(parties.prepare.mock.calls[0]?.[1]).toBe('dex_browser_trader');
    });

    it('refuses a different wallet key while a preparation is current', async () => {
      const signer = await approveSigner('second-key-trader');
      await signer.prepare();
      const response = await request('second-key-trader', 'POST', `/v1/onboardings/${signer.id}/party/prepare`, {
        publicKey: 'another-key',
      });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ detail: 'A different wallet key is already prepared' });
    });

    it('passes a Canton refusal through with its code and saves no preparation', async () => {
      const signer = await approveSigner('existing-party-trader');
      parties.prepare.mockRejectedValue(
        new HttpError(409, 'This party is already registered on the synchronizer', 'PARTY_ALREADY_EXISTS'),
      );
      const response = await signer.prepare();
      expect(response.json()).toEqual({
        status: 409,
        title: 'Conflict',
        code: 'PARTY_ALREADY_EXISTS',
        detail: 'This party is already registered on the synchronizer',
      });
      expect((await signer.loadOwnOnboarding()).json<Onboarding>()).toMatchObject({
        status: 'AWAITING_PARTY',
        party: null,
      });
    });

    it('hides an unexpected Canton failure behind a generic 500', async () => {
      const signer = await approveSigner('canton-down-trader');
      parties.prepare.mockRejectedValue(new Error('connect ECONNREFUSED 10.42.0.7:3975 token=secret'));
      const response = await signer.prepare();
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        status: 500,
        title: 'Internal Server Error',
        detail: 'The request could not be completed',
      });
    });
  });

  describe('submitting the signature', () => {
    it.each<[string, (preparationId: string) => object]>([
      ['a missing preparation ID', () => ({ signature: 'AAAA' })],
      ['a preparation ID that is not a UUID', () => ({ preparationId: 'latest', signature: 'AAAA' })],
      ['a blank signature', (preparationId) => ({ preparationId, signature: ' ' })],
      ['a signature of 101 characters', (preparationId) => ({ preparationId, signature: 'A'.repeat(101) })],
      ['an unknown field', (preparationId) => ({ preparationId, signature: 'AAAA', fingerprint: '1220' })],
    ])('rejects %s', async (_case, body) => {
      const trader = `submit-body-${String(_case.length)}-${_case.slice(-8).replaceAll(' ', '-').toLowerCase()}`;
      const signer = await approveSigner(trader);
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId ?? '';
      const response = await request(trader, 'POST', `/v1/onboardings/${signer.id}/party/submit`, body(preparationId));
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(parties.allocate).not.toHaveBeenCalled();
    });

    it('refuses a submission before any preparation, for another preparation, or without a first signature', async () => {
      const signer = await approveSigner('submit-order-trader');
      const other = '00000000-0000-4000-8000-000000000000';
      expect((await signer.submit(other)).statusCode).toBe(409);
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      expect((await signer.submit(other)).statusCode).toBe(409);
      const unsigned = await signer.retry(preparationId);
      expect(unsigned.statusCode).toBe(400);
      expect(unsigned.json()).toMatchObject({ detail: 'Sign the prepared topology before submitting it' });
      expect(parties.allocate).not.toHaveBeenCalled();
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().party?.status).toBe('PREPARED');
    });

    it.each<[string, (signer: Awaited<ReturnType<typeof approveSigner>>) => string]>([
      ['text that is not base64', () => 'not base64!'],
      ['three zero bytes', () => 'AAAA'],
      ['a truncated signature', () => 'MEQCIA=='],
      ['a signature over other bytes', (signer) => signer.signHash(randomBytes(34))],
    ])('rejects %s with its own code', async (forgery, forge) => {
      const trader = toSubject('bad-signature', forgery);
      const signer = await approveSigner(trader);
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      const response = await request(trader, 'POST', `/v1/onboardings/${signer.id}/party/submit`, {
        preparationId,
        signature: forge(signer),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_PREPARATION_SIGNATURE' });
      expect(parties.allocate).not.toHaveBeenCalled();
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().party?.status).toBe('PREPARED');
    });

    it('registers the party, binds the account and issues access in the one submitting request', async () => {
      const signer = await approveSigner('happy-trader');
      const prepared = (await signer.prepare()).json<Onboarding>();
      parties.allocate.mockImplementation(() => {
        parties.isRegistered.mockResolvedValue(true);
        return Promise.resolve();
      });
      ledger.issue.mockResolvedValue({ updateId: 'update-1', grants: [createGrantFor('operator-pool')] });
      const completed = (await signer.submit(prepared.party?.preparationId)).json<Onboarding>();
      expect(completed.status).toBe('COMPLETED');
      expect(completed.party).toEqual({ ...prepared.party, status: 'CONFIRMED' });
      expect(completed.ledgerSteps).toEqual([
        {
          ...createGrantFor('operator-pool'),
          updateId: 'update-1',
          commandId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        },
      ]);
      expect(parties.allocate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accessToken: expect.any(String) as string }),
        expect.objectContaining({ partyId: signer.partyId, preparationId: prepared.party?.preparationId }),
        expect.any(String),
      );
      expect(ledger.issue).toHaveBeenCalledExactlyOnceWith(
        {
          commandId: completed.ledgerSteps[0]?.commandId,
          beginOffset: 100,
          operator: 'operator',
          trader: signer.partyId,
          poolIds: ['operator-pool'],
        },
        expect.any(Function),
      );
      expect((await request('happy-trader', 'GET', '/v1/me')).json()).toMatchObject({ partyId: signer.partyId });

      // Nothing more is sent once the onboarding is complete.
      expect((await signer.loadOwnOnboarding()).json()).toEqual(completed);
      expect((await signer.retry(prepared.party?.preparationId)).json()).toEqual(completed);
      expect((await signer.submit(prepared.party?.preparationId)).json()).toEqual(completed);
      expect(parties.allocate).toHaveBeenCalledOnce();
      expect(ledger.issue).toHaveBeenCalledOnce();
      expect(ledger.recover).not.toHaveBeenCalled();
    });

    it('accepts an Ed25519 wallet key and its raw 64-byte signature', async () => {
      const { generateKeyPairSync, randomBytes, sign } = await import('node:crypto');
      const onboarding = await t.apply('ed25519-trader');
      await t.review('operator', onboarding.id, {
        decision: 'APPROVED',
        approvedPoolIds: ['operator-pool'],
        partyHint: null,
      });
      const key = generateKeyPairSync('ed25519');
      const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
      const multiHash = Buffer.concat([Buffer.from([0x12, 0x20]), randomBytes(32)]);
      parties.prepare.mockResolvedValue({
        publicKey,
        partyId: 'dex_ed::namespace',
        multiHash: multiHash.toString('base64'),
        publicKeyFingerprint: 'ed-key',
        participantId: 'participant',
        synchronizerId: 'sync',
        topologyTransactions: ['dG9wb2xvZ3k='],
      });
      const route = `/v1/onboardings/${onboarding.id}/party`;
      const preparationId = (
        await request('ed25519-trader', 'POST', `${route}/prepare`, { publicKey })
      ).json<Onboarding>().party?.preparationId;
      const tampered = sign(null, randomBytes(34), key.privateKey).toString('base64');
      expect(
        (await request('ed25519-trader', 'POST', `${route}/submit`, { preparationId, signature: tampered })).statusCode,
      ).toBe(400);
      const signature = sign(null, multiHash, key.privateKey).toString('base64');
      const submitted = await request('ed25519-trader', 'POST', `${route}/submit`, { preparationId, signature });
      expect(submitted.json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
      expect(parties.allocate.mock.calls[0]?.[2]).toBe(signature);
    });

    it('lets only one application reserve a party ID', async () => {
      const first = await approveSigner('reserve-first');
      const firstPreparation = (await first.prepare()).json<Onboarding>().party?.preparationId;
      const second = await approveSigner('reserve-second', undefined, first.partyId);
      const secondPreparation = (await second.prepare()).json<Onboarding>().party;
      expect(secondPreparation?.partyId).toBe(first.partyId);
      expect((await first.submit(firstPreparation)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
      const refused = await second.submit(secondPreparation?.preparationId);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ detail: 'This party is already reserved for another application' });
      expect((await second.loadOwnOnboarding()).json<Onboarding>().party?.status).toBe('PREPARED');
      expect(parties.allocate).toHaveBeenCalledOnce();
    });

    it('refuses to bind a registered party to an account that already has another one', async () => {
      const signer = await approveSigner('rebound-trader');
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      await t.db
        .updateTable('accounts')
        .set({ party_id: 'another::party' })
        .where('subject', '=', 'rebound-trader')
        .execute();
      parties.isRegistered.mockResolvedValue(true);
      const response = await signer.submit(preparationId);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ detail: 'This account already has a different party' });
      const row = await t.db
        .selectFrom('onboardings')
        .select('party_status')
        .where('id', '=', signer.id)
        .executeTakeFirstOrThrow();
      expect(row.party_status).toBe('SUBMITTING');
      expect(ledger.issue).not.toHaveBeenCalled();
    });
  });

  describe('reading while a registration is unresolved', () => {
    it('never allocates or issues from a read, and picks up a registration that Canton confirmed meanwhile', async () => {
      const signer = await approveSigner('reconciled-trader');
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      parties.allocate.mockRejectedValue(new Error('response lost'));
      expect((await signer.submit(preparationId)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
      expect(
        (await request('reconciled-trader', 'GET', `/v1/onboardings/${signer.id}`)).json<Onboarding>().status,
      ).toBe('PARTY_UNRESOLVED');
      expect(parties.allocate).toHaveBeenCalledOnce();

      parties.isRegistered.mockResolvedValue(true);
      const confirmed = (await signer.loadOwnOnboarding()).json<Onboarding>();
      expect(confirmed).toMatchObject({ status: 'LEDGER_PENDING', party: { status: 'CONFIRMED' }, ledgerSteps: [] });
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_PENDING');
      expect(parties.allocate).toHaveBeenCalledOnce();
      expect(ledger.loadLedgerEnd).not.toHaveBeenCalled();
      expect(ledger.issue).not.toHaveBeenCalled();
      expect(ledger.recover).not.toHaveBeenCalled();

      // The retry button resubmits without a signature and is what issues the access.
      ledger.issue.mockResolvedValue({ updateId: 'update-2', grants: [createGrantFor('operator-pool')] });
      expect((await signer.retry(preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      expect(parties.allocate).toHaveBeenCalledOnce();
    });

    it.each([
      ['a new signature', 'submit'],
      ['a retry', 'retry'],
    ] as const)('keeps a conflicting registration closed to %s', async (attempt, send) => {
      const signer = await approveSigner(toSubject('conflict-trader', attempt));
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      parties.isRegistered.mockRejectedValue(new HttpError(409, 'Wallet topology differs', 'PARTY_TOPOLOGY_CHANGED'));
      expect((await signer.submit(preparationId)).json<Onboarding>().status).toBe('PARTY_CONFLICT');
      parties.isRegistered.mockResolvedValue(true);
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('PARTY_CONFLICT');
      const response = await signer[send](preparationId);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ detail: 'This party preparation was rejected' });
      expect((await signer.prepare()).json<Onboarding>().party?.preparationId).toBe(preparationId);
      expect(parties.allocate).not.toHaveBeenCalled();
    });
  });
});
