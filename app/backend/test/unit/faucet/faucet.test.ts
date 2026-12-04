import { randomBytes, randomUUID } from 'node:crypto';
import type { FaucetPreparation, Onboarding, PartyChallenge, WalletFaucetGrant } from '@canton-dex/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Faucet } from '../../../src/faucet/faucet-ledger.js';
import { HttpError } from '../../../src/platform/errors.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

const BASE = { instrumentId: 'BASE', decimals: 6, defaultAmount: '1000', maxAmount: '100000' };
const QUOTE = { ...BASE, instrumentId: 'QUOTE' };
const createTemplate = (name: string) => ({ id: `faucet:${name}`, query: `#faucet:${name}` });
const venueFaucet: Faucet = {
  templates: {
    faucet: createTemplate('TestTokenFaucet'),
    grant: createTemplate('TestTokenGrant'),
    receipt: createTemplate('TestTokenReceipt'),
    rules: createTemplate('TokenRules'),
    holding: createTemplate('TokenHolding'),
  },
  operator: 'operator',
  contractId: 'faucet',
  rules: {
    contractId: 'rules',
    templateId: 'faucet:TokenRules',
    value: {},
    createdEventBlob: 'blob',
    createdAt: '2026-01-01T00:00:00Z',
  },
  instruments: [BASE, QUOTE],
  grants: [],
  claims: [],
};
const amounts = [
  { instrumentId: 'BASE', amount: '250.5' },
  { instrumentId: 'QUOTE', amount: '1000' },
];

describe.skipIf(!hasDatabase)('test-token faucet', () => {
  const t = useOnboardingApp();
  const { faucet, request, registerSigner } = t;
  let hash: Buffer;

  beforeEach(() => {
    hash = randomBytes(32);
    faucet.loadFaucet.mockResolvedValue(venueFaucet);
    faucet.issueGrant.mockResolvedValue('grant-contract');
    faucet.prepareClaim.mockResolvedValue({
      preparedTransaction: 'prepared-transaction',
      hash: hash.toString('base64'),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const prepare = (trader: string, body: object = { amounts }) => request(trader, 'POST', '/v1/faucet/claims', body);
  const submit = (trader: string, grantId: string | undefined, signature: string) =>
    request(trader, 'POST', '/v1/faucet/claims/submit', { grantId, signature });
  /** The ledger now holds the receipt of this grant. */
  function recordClaim(grantId: string) {
    faucet.loadFaucet.mockResolvedValue({ ...venueFaucet, claims: [{ contractId: 'receipt', grantId, amounts }] });
  }

  describe('access', () => {
    it.each([
      ['GET', '/v1/faucet'],
      ['POST', '/v1/faucet/claims'],
      ['POST', '/v1/faucet/claims/submit'],
      ['POST', '/v1/faucet/wallet-grants'],
      ['GET', '/v1/faucet/claims/00000000-0000-4000-8000-000000000000'],
      ['GET', '/v1/balances'],
    ] as const)('answers 401 to an anonymous %s %s and 403 to an operator', async (method, url) => {
      expect((await t.requestAnonymously(method, url)).statusCode).toBe(401);
      expect((await request('operator', method, url, method === 'POST' ? { amounts } : undefined)).statusCode).toBe(
        403,
      );
      for (const boundary of Object.values(faucet)) expect(boundary).not.toHaveBeenCalled();
    });

    it('lists the instruments to any trader, and an empty list on a venue without a faucet', async () => {
      expect((await request('faucet-visitor', 'GET', '/v1/faucet')).json()).toEqual([BASE, QUOTE]);
      expect(faucet.loadFaucet).toHaveBeenCalledExactlyOnceWith();
      faucet.loadFaucet.mockResolvedValue(null);
      expect((await request('faucet-visitor', 'GET', '/v1/faucet')).json()).toEqual([]);
    });

    it('requires a registered party to claim or to read balances', async () => {
      const applicant = await t.approveSigner('faucet-applicant');
      await applicant.prepare();
      for (const response of [
        await prepare('faucet-applicant'),
        await submit('faucet-applicant', randomUUID(), 'c2lnbmF0dXJl'),
        await request('faucet-applicant', 'GET', '/v1/balances'),
      ]) {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'PARTY_REQUIRED' });
      }
      expect(faucet.loadFaucet).not.toHaveBeenCalled();
      expect(faucet.listBalances).not.toHaveBeenCalled();
    });

    it('closes to a trader whose party is registered but whose approval no longer stands', async () => {
      const signer = await t.approveSigner('faucet-unapproved');
      const prepared = (await signer.prepare()).json<Onboarding>();
      t.parties.isRegistered.mockResolvedValue(true);
      // The delegation changed after the review, so the venue has to review this trader again.
      t.ledger.issue.mockRejectedValueOnce(new HttpError(409, 'Review again', 'REVIEW_AUTHORITY_CHANGED'));
      expect((await signer.submit(prepared.party?.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'AWAITING_REVIEW',
        party: { status: 'CONFIRMED' },
      });
      for (const response of [
        await prepare('faucet-unapproved'),
        await submit('faucet-unapproved', randomUUID(), 'c2lnbmF0dXJl'),
        await request('faucet-unapproved', 'GET', '/v1/balances'),
      ]) {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ detail: 'The venue must approve this application first' });
      }
      expect(faucet.loadFaucet).not.toHaveBeenCalled();
      expect(faucet.listBalances).not.toHaveBeenCalled();
    });

    it('refuses a claim on a venue without a faucet', async () => {
      await registerSigner('no-faucet-trader');
      faucet.loadFaucet.mockResolvedValue(null);
      const response = await prepare('no-faucet-trader');
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'FAUCET_NOT_CONFIGURED' });
      expect(faucet.issueGrant).not.toHaveBeenCalled();
    });
  });

  describe('request validation', () => {
    it.each([
      ['a missing amount list', {}],
      ['an empty amount list', { amounts: [] }],
      ['twenty-one amounts', { amounts: Array.from({ length: 21 }, () => amounts[0]) }],
      ['amounts that are not a list', { amounts: amounts[0] }],
      ['a blank instrument', { amounts: [{ instrumentId: ' ', amount: '1' }] }],
      ['a missing amount', { amounts: [{ instrumentId: 'BASE' }] }],
      ['a numeric amount', { amounts: [{ instrumentId: 'BASE', amount: 1 }] }],
      ['a negative amount', { amounts: [{ instrumentId: 'BASE', amount: '-1' }] }],
      ['an amount with an exponent', { amounts: [{ instrumentId: 'BASE', amount: '1e3' }] }],
      ['an amount with a leading zero', { amounts: [{ instrumentId: 'BASE', amount: '01' }] }],
      ['an amount with eleven decimal places', { amounts: [{ instrumentId: 'BASE', amount: '1.00000000001' }] }],
      ['an unknown amount field', { amounts: [{ ...amounts[0], admin: 'dvv' }] }],
      ['an unknown field', { amounts, party: 'another::1220' }],
    ])('rejects %s before reading the ledger', async (_case, body) => {
      const response = await prepare('faucet-validation', body);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      expect(faucet.loadFaucet).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing grant ID', { signature: 'c2lnbmF0dXJl' }],
      ['a grant ID that is not a UUID', { grantId: 'grant', signature: 'c2lnbmF0dXJl' }],
      ['a missing signature', { grantId: randomUUID() }],
      ['a blank signature', { grantId: randomUUID(), signature: ' ' }],
      ['a signature of 101 characters', { grantId: randomUUID(), signature: 'a'.repeat(101) }],
      ['an unknown field', { grantId: randomUUID(), signature: 'c2lnbmF0dXJl', signedBy: 'key' }],
    ])('rejects a submission with %s', async (_case, body) => {
      const response = await request('faucet-validation', 'POST', '/v1/faucet/claims/submit', body);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    });

    it.each([
      ['an instrument the faucet does not hand out', [{ instrumentId: 'GOLD', amount: '1' }]],
      ['a zero amount', [{ instrumentId: 'BASE', amount: '0' }]],
      ['an amount above the maximum', [{ instrumentId: 'BASE', amount: '100000.000001' }]],
      ['more decimal places than the instrument has', [{ instrumentId: 'BASE', amount: '1.0000001' }]],
      ['an instrument listed twice', [amounts[0], amounts[0]]],
      ['one bad amount among good ones', [...amounts, { instrumentId: 'GOLD', amount: '1' }]],
    ])('refuses %s without issuing a grant', async (_case, requested) => {
      const trader = `faucet-limits-${randomUUID().slice(0, 8)}`;
      await registerSigner(trader);
      const response = await prepare(trader, { amounts: requested });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'AMOUNT_NOT_GRANTED' });
      expect(faucet.issueGrant).not.toHaveBeenCalled();
    });

    it('grants an amount at the maximum and at the instrument precision', async () => {
      await registerSigner('faucet-boundary');
      const boundary = [
        { instrumentId: 'BASE', amount: '100000' },
        { instrumentId: 'QUOTE', amount: '0.000001' },
      ];
      expect((await prepare('faucet-boundary', { amounts: boundary })).statusCode).toBe(200);
    });
  });

  describe('claiming', () => {
    it('issues one grant, prepares its claim with the trader’s own token and returns what the wallet checks and signs', async () => {
      const signer = await registerSigner('faucet-claimer');
      const before = Date.now();
      const response = await prepare('faucet-claimer');
      expect(response.statusCode).toBe(200);
      const preparation = response.json<FaucetPreparation>();
      expect(preparation).toEqual({
        grantId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        amounts,
        preparedTransaction: 'prepared-transaction',
        hash: hash.toString('base64'),
        expiresAt: expect.any(String) as string,
      });
      const lifetime = Date.parse(preparation.expiresAt) - before;
      expect(lifetime).toBeGreaterThanOrEqual(45_000);
      expect(lifetime).toBeLessThan(50_000);
      expect(faucet.loadFaucet).toHaveBeenCalledExactlyOnceWith({
        trader: expect.objectContaining({ accessToken: expect.any(String) as string }) as object,
        party: signer.partyId,
      });
      expect(faucet.issueGrant).toHaveBeenCalledExactlyOnceWith(venueFaucet, signer.partyId, {
        grantId: preparation.grantId,
        amounts,
      });
      expect(faucet.prepareClaim).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accessToken: expect.any(String) as string }),
        expect.objectContaining({ partyId: signer.partyId, publicKey: signer.publicKey, synchronizerId: 'sync' }),
        venueFaucet,
        'grant-contract',
        preparation.expiresAt,
      );
    });

    it('executes the signed claim and answers with the receipt', async () => {
      const signer = await registerSigner('faucet-signer');
      const { grantId } = (await prepare('faucet-signer')).json<FaucetPreparation>();
      const signature = signer.signHash(hash);
      faucet.executeClaim.mockImplementation(() => {
        recordClaim(grantId);
        return Promise.resolve();
      });
      const response = await submit('faucet-signer', grantId, signature);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ grantId, amounts });
      expect(faucet.executeClaim).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accessToken: expect.any(String) as string }),
        expect.objectContaining({ partyId: signer.partyId, publicKey: signer.publicKey }),
        'prepared-transaction',
        signature,
      );
    });

    it('answers CLAIM_EXPIRED to a retry after the claim succeeded, and mints nothing more', async () => {
      const signer = await registerSigner('faucet-retrier');
      const { grantId } = (await prepare('faucet-retrier')).json<FaucetPreparation>();
      const signature = signer.signHash(hash);
      recordClaim(grantId);
      expect((await submit('faucet-retrier', grantId, signature)).statusCode).toBe(200);
      // The client lost that reply and sends the claim again: its preparation went with the grant.
      const retry = await submit('faucet-retrier', grantId, signature);
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toMatchObject({ code: 'CLAIM_EXPIRED' });
      expect(faucet.executeClaim).toHaveBeenCalledTimes(1);
    });

    it('lets the request that finishes last win when two overlap, and refuses the other', async () => {
      const signer = await registerSigner('faucet-racer');
      const issue: ((grantCid: string) => void)[] = [];
      faucet.issueGrant.mockImplementation(() => new Promise<string>((resolve) => issue.push(resolve)));
      const responses = [prepare('faucet-racer'), prepare('faucet-racer')];
      await vi.waitFor(() => {
        expect(issue).toHaveLength(2);
      });
      // Both requests read the ledger before either grant existed, so neither withdraws the other's.
      const [slow, fast] = faucet.issueGrant.mock.calls.map(([read, , grant]) => {
        expect(read.grants).toEqual([]);
        return grant.grantId;
      });
      issue[1]?.('fast-grant');
      await vi.waitFor(() => {
        expect(faucet.prepareClaim).toHaveBeenCalledTimes(1);
      });
      issue[0]?.('slow-grant');
      for (const response of await Promise.all(responses)) expect(response.statusCode).toBe(200);
      const signature = signer.signHash(hash);
      expect((await submit('faucet-racer', fast ?? '', signature)).json()).toMatchObject({ code: 'CLAIM_EXPIRED' });
      recordClaim(slow ?? '');
      expect((await submit('faucet-racer', slow ?? '', signature)).statusCode).toBe(200);
      expect(faucet.executeClaim).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.anything(),
        'prepared-transaction',
        signature,
      );
    });

    it('rejects a signature by another key or over another hash before asking Canton, and still accepts the right one', async () => {
      const signer = await registerSigner('faucet-forger');
      const stranger = await registerSigner('faucet-stranger');
      const { grantId } = (await prepare('faucet-forger')).json<FaucetPreparation>();
      for (const forged of [stranger.signHash(hash), signer.signHash(randomBytes(32)), 'bm90LWEtc2lnbmF0dXJl']) {
        const response = await submit('faucet-forger', grantId, forged);
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: 'INVALID_PREPARATION_SIGNATURE' });
      }
      expect(faucet.executeClaim).not.toHaveBeenCalled();
      recordClaim(grantId);
      expect((await submit('faucet-forger', grantId, signer.signHash(hash))).statusCode).toBe(200);
    });

    it('keeps a claim to the account and the request it was prepared for', async () => {
      const first = await registerSigner('faucet-owner');
      const other = await registerSigner('faucet-other');
      const { grantId } = (await prepare('faucet-owner')).json<FaucetPreparation>();
      const signature = first.signHash(hash);
      for (const response of [
        await submit('faucet-other', grantId, other.signHash(hash)),
        await submit('faucet-owner', randomUUID(), signature),
      ]) {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ code: 'CLAIM_EXPIRED' });
      }
      // A newer request replaces the grant, so the older preparation can no longer be claimed.
      const replaced = (await prepare('faucet-owner')).json<FaucetPreparation>();
      expect(replaced.grantId).not.toBe(grantId);
      expect((await submit('faucet-owner', grantId, signature)).json()).toMatchObject({ code: 'CLAIM_EXPIRED' });
      expect(faucet.executeClaim).not.toHaveBeenCalled();
    });

    it('refuses a claim once its signing window closed', async () => {
      const signer = await registerSigner('faucet-late');
      const { grantId, expiresAt } = (await prepare('faucet-late')).json<FaucetPreparation>();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(expiresAt) });
      const response = await submit('faucet-late', grantId, signer.signHash(hash));
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'CLAIM_EXPIRED' });
      expect(faucet.executeClaim).not.toHaveBeenCalled();
    });

    it('answers with the receipt when Canton committed the claim but its reply was lost', async () => {
      const signer = await registerSigner('faucet-lost-reply');
      const { grantId } = (await prepare('faucet-lost-reply')).json<FaucetPreparation>();
      faucet.executeClaim.mockImplementation(() => {
        recordClaim(grantId);
        return Promise.reject(new Error('socket hang up'));
      });
      const response = await submit('faucet-lost-reply', grantId, signer.signHash(hash));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ grantId, amounts });
    });

    it('hides a Canton failure that recorded no claim and lets the same signature be submitted again', async () => {
      const signer = await registerSigner('faucet-retry');
      const { grantId } = (await prepare('faucet-retry')).json<FaucetPreparation>();
      const signature = signer.signHash(hash);
      faucet.executeClaim.mockRejectedValueOnce(new Error('participant unavailable: internal detail'));
      const failed = await submit('faucet-retry', grantId, signature);
      expect(failed.statusCode).toBe(500);
      expect(failed.body).not.toContain('internal detail');
      // A receipt of another grant does not answer for this one.
      recordClaim(randomUUID());
      expect((await submit('faucet-retry', grantId, signature)).statusCode).toBe(500);
      recordClaim(grantId);
      expect((await submit('faucet-retry', grantId, signature)).statusCode).toBe(200);
      expect(faucet.executeClaim).toHaveBeenCalledTimes(3);
    });

    it('answers 500 when Canton fails to grant or to prepare, and the next request starts over', async () => {
      await registerSigner('faucet-unprepared');
      faucet.issueGrant.mockRejectedValueOnce(new Error('participant unavailable'));
      expect((await prepare('faucet-unprepared')).statusCode).toBe(500);
      expect(faucet.prepareClaim).not.toHaveBeenCalled();
      faucet.prepareClaim.mockRejectedValueOnce(new Error('participant unavailable'));
      expect((await prepare('faucet-unprepared')).statusCode).toBe(500);
      expect(faucet.issueGrant).toHaveBeenCalledTimes(2);
    });
  });

  /** Challenges the trader's wallet party. Confirming it links the party by Ping, without a topology. */
  async function challengeTrader(trader: string) {
    const { id, partyId } = await t.approveSigner(trader);
    const route = `/v1/onboardings/${id}/party`;
    t.ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 10 });
    const { preparationId } = (await request(trader, 'POST', route + '/challenge', { partyId })).json<PartyChallenge>();
    return {
      partyId,
      confirm: async () => {
        t.ledger.hasPing.mockResolvedValue(true);
        t.ledger.issue.mockResolvedValue({
          updateId: 'access',
          grants: [{ poolId: 'operator-pool', contractId: 'grant', issuer: 'dvv' }],
        });
        return (await request(trader, 'POST', route + '/confirm', { preparationId })).json<Onboarding>();
      },
    };
  }

  it('issues a wallet grant only after the venue verifies the party Ping', async () => {
    const trader = 'wallet-faucet-trader';
    const { partyId, confirm } = await challengeTrader(trader);
    const requestGrant = () => request(trader, 'POST', '/v1/faucet/wallet-grants', { amounts });
    expect((await requestGrant()).statusCode).toBe(409);
    expect(faucet.issueGrant).not.toHaveBeenCalled();
    expect((await confirm()).verifiedPartyId).toBe(partyId);
    const prepared = (await requestGrant()).json<WalletFaucetGrant>();
    expect(prepared).toMatchObject({
      partyId,
      amounts,
      synchronizerId: 'sync',
      grantContractId: 'grant-contract',
      registry: { createdEventBlob: 'blob' },
    });
    expect(faucet.prepareClaim).not.toHaveBeenCalled();
    recordClaim(prepared.grantId);
    expect((await request(trader, 'GET', '/v1/faucet/claims/' + prepared.grantId)).json()).toEqual({
      grantId: prepared.grantId,
      amounts,
    });
    expect((await request('unlinked', 'GET', '/v1/faucet/claims/' + prepared.grantId)).statusCode).toBe(409);
  });

  it('looks up a receipt for the registered party after the claim response is lost', async () => {
    const signer = await registerSigner('receipt-holder');
    const grantId = randomUUID();
    const requestClaim = () => request('receipt-holder', 'GET', '/v1/faucet/claims/' + grantId);
    expect((await requestClaim()).json()).toBeNull();
    recordClaim(grantId);
    expect((await requestClaim()).json()).toEqual({ grantId, amounts });
    const recipient = faucet.loadFaucet.mock.lastCall?.[0];
    expect(recipient?.trader.accessToken).toBeTruthy();
    expect(recipient?.party).toBe(signer.partyId);
  });

  it('has the venue read a wallet-linked party’s balances, since its DEX login may hold no rights for it', async () => {
    const trader = 'wallet-balance-trader';
    const { partyId, confirm } = await challengeTrader(trader);
    await confirm();
    const balances = [{ admin: 'dvv', instrumentId: 'BASE', available: '250.5', locked: '0' }];
    faucet.listLinkedBalances.mockResolvedValue(balances);
    expect((await request(trader, 'GET', '/v1/balances')).json()).toEqual(balances);
    expect(faucet.listLinkedBalances).toHaveBeenCalledExactlyOnceWith(partyId);
    expect(faucet.listBalances).not.toHaveBeenCalled();

    faucet.listLinkedBalances.mockResolvedValue(null);
    const response = await request(trader, 'GET', '/v1/balances');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'FAUCET_NOT_CONFIGURED' });
  });

  it('reads the balances of the caller’s own party with the caller’s token', async () => {
    const signer = await registerSigner('faucet-holder');
    const balances = [{ admin: 'dvv', instrumentId: 'BASE', available: '250.5', locked: '0' }];
    faucet.listBalances.mockResolvedValue(balances);
    const response = await request('faucet-holder', 'GET', '/v1/balances');
    expect(response.json()).toEqual(balances);
    expect(faucet.listBalances).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ accessToken: expect.any(String) as string }),
      signer.partyId,
    );
    expect(faucet.listLinkedBalances).not.toHaveBeenCalled();
  });
});
