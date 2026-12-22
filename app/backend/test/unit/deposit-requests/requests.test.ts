import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  toDepositSettlementId,
  type DepositPreparation,
  type DepositQuote,
  type DepositRequestPage,
  type PartyChallenge,
  type Profile,
} from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import { venueSynchronizerId as synchronizerId } from '../../venue-fixture.js';
import { depositLedger } from '../../../src/deposits/deposit-ledger.js';
import { savePoolPause } from '../../../src/venue/store.js';
import * as fixture from '../../deposit-fixture.js';
import { queued } from '../../settlement-fixture.js';
import {
  createGrantFor,
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';
import { createContract } from '../../ledger-fixture.js';

vi.mock(import('../../../src/deposits/deposit-ledger.js'));

const basePath = '/v1/deposit-requests';
const bitcoin = createReviewablePool('bitcoin-pool');
const deposit = { baseAmount: '9999999999999999999999999999.9999999999', quoteAmount: '0.0000000001' };

describe.skipIf(!hasDatabase)('deposit requests', () => {
  const deposits = vi.mocked(depositLedger, true);
  const app = useOnboardingApp();
  const { request, requestAnonymously, loadOperatorPools } = app;
  const list = (operator = 'operator', query: Record<string, string> = {}) => {
    const params = new URLSearchParams(query);
    return request(operator, 'GET', params.size ? `${basePath}?${params.toString()}` : basePath);
  };

  async function seedRequests(
    trader: string,
    poolId: string,
    requestIds: string[],
    createdAt: string,
  ): Promise<string> {
    const { accountId } = (await request(trader, 'GET', '/v1/me')).json<Profile>();
    await app.db
      .insertInto('deposit_requests')
      .values(
        requestIds.map((id) => ({
          id,
          trader_account_id: accountId,
          pool_id: poolId,
          base_amount: deposit.baseAmount,
          quote_amount: deposit.quoteAmount,
          preparation: JSON.stringify({ preparation: { command: { partyId: `${trader}::venue` } } }),
          created_at: createdAt,
        })),
      )
      .execute();
    return accountId;
  }

  it.each([
    ['POST', `${basePath}/quote`],
    ['PUT', `${basePath}/${randomUUID()}/prepare`],
    ['POST', `${basePath}/${randomUUID()}/submit`],
    ['GET', `${basePath}/${randomUUID()}`],
  ] as const)('answers 401 to an anonymous %s %s and 403 to an operator', async (method, url) => {
    expect((await requestAnonymously(method, url)).statusCode).toBe(401);
    expect((await request('operator', method, url, method === 'GET' ? undefined : {})).statusCode).toBe(403);
    expect(vi.mocked(depositLedger.findDepositPool)).not.toHaveBeenCalled();
  });

  it('lists only the requests of active delegated pools, to operators alone', async () => {
    const first = createReviewablePool(randomUUID());
    const second = createReviewablePool(randomUUID());
    const firstId = randomUUID();
    const secondId = randomUUID();
    const aliceAccountId = await seedRequests('alice', first.poolId, [firstId], '2026-11-01T00:00:00.5Z');
    await seedRequests('bob', second.poolId, [secondId], '2026-11-01T00:00:00Z');
    await app.db.updateTable('deposit_requests').set({ confirmation: '{}' }).where('id', '=', firstId).execute();
    expect((await list('alice')).statusCode).toBe(403);
    expect((await requestAnonymously('GET', basePath)).statusCode).toBe(401);

    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [first] });
    expect((await list()).json()).toEqual({
      items: [
        {
          requestId: firstId,
          traderAccountId: aliceAccountId,
          partyId: 'alice::venue',
          poolId: first.poolId,
          ...deposit,
          createdAt: '2026-11-01T00:00:00.500Z',
          status: 'confirmed',
          result: queued,
        },
      ],
      nextCursor: null,
      pools: [first],
    });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [second] });
    expect((await list()).json<DepositRequestPage>().items).toMatchObject([{ requestId: secondId, status: 'pending' }]);
    expect((await list('operator', { cursor: firstId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue(NOT_DELEGATED);
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [] });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
  });

  it('pages by exact timestamp and ID through ties and a newer insert', async () => {
    const pool = createReviewablePool(randomUUID());
    const tiedIds = Array.from({ length: 27 }, () => randomUUID()).toSorted();
    const olderId = randomUUID();
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [pool] });
    await seedRequests('alice', pool.poolId, tiedIds, '2026-11-01T00:00:00.000002Z');
    await seedRequests('alice', pool.poolId, [olderId], '2026-11-01T00:00:00.000001Z');

    const first = await list();
    expect(first.statusCode).toBe(200);
    const firstPage = first.json<DepositRequestPage>();
    expect(firstPage.items.map(({ requestId }) => requestId)).toEqual(tiedIds.slice(0, 25));
    expect(firstPage.nextCursor).toBe(tiedIds.at(24));
    expect(firstPage.pools).toEqual([pool]);
    assert(firstPage.nextCursor);

    const newerId = randomUUID();
    await seedRequests('alice', pool.poolId, [newerId], '2026-11-01T00:00:00.000003Z');
    const second = await list('operator', { cursor: firstPage.nextCursor });
    expect(second.statusCode).toBe(200);
    const secondPage = second.json<DepositRequestPage>();
    expect(secondPage.items.map(({ requestId }) => requestId)).toEqual([...tiedIds.slice(25), olderId]);
    expect(secondPage.nextCursor).toBeNull();

    const refreshed = (await list()).json<DepositRequestPage>();
    expect(refreshed.items[0]?.requestId).toBe(newerId);
  });

  async function seedSearch(label: string) {
    const newest = { ...createReviewablePool(randomUUID()), name: 'Coffee/USDC' };
    const target = { ...createReviewablePool(`pool-gold-${randomUUID()}`), name: 'Gold %_/USDC' };
    const hidden = { ...target, poolId: `pool-gold-${randomUUID()}` };
    const newestIds = Array.from({ length: 26 }, () => randomUUID()).toSorted();
    const targetId = randomUUID();
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [newest, target] });
    const trader = toSubject('deposit-search', label);
    await seedRequests(toSubject('newer', label), newest.poolId, newestIds, '2026-11-01T00:00:01Z');
    const traderAccountId = await seedRequests(trader, target.poolId, [targetId], '2026-11-01T00:00:00Z');
    await seedRequests(trader, hidden.poolId, [randomUUID()], '2026-11-01T00:00:02Z');
    return { pools: [newest, target], newestIds, targetId, traderAccountId };
  }

  it.each(['request ID', 'trader account', 'party ID', 'pool ID', 'pool name'] as const)(
    'finds literal case-insensitive matches on the %s beyond the first page in delegated pools',
    async (label) => {
      const { pools, targetId, traderAccountId } = await seedSearch(label);
      const search = {
        'request ID': targetId.toUpperCase(),
        'trader account': traderAccountId.toUpperCase(),
        'party ID': 'DEPOSIT-SEARCH-',
        'pool ID': '  POOL-GOLD  ',
        'pool name': 'gOlD %_',
      }[label];
      const response = await list('operator', { search });
      expect(response.statusCode).toBe(200);
      const page = response.json<DepositRequestPage>();
      expect(page.items.map(({ requestId }) => requestId)).toEqual([targetId]);
      expect(page.nextCursor).toBeNull();
      expect(page.pools).toEqual(pools);
    },
  );

  it('uses the cursor only for rows visible in the active search', async () => {
    const { newestIds } = await seedSearch('paged');
    const firstPage = (await list()).json<DepositRequestPage>();
    expect(firstPage.items.map(({ requestId }) => requestId)).toEqual(newestIds.slice(0, 25));
    const filtered = (await list('operator', { search: 'coffee' })).json<DepositRequestPage>();
    assert(filtered.nextCursor);
    const tail = await list('operator', { search: 'COFFEE', cursor: filtered.nextCursor });
    expect(tail.statusCode).toBe(200);
    expect(tail.json<DepositRequestPage>().items.map(({ requestId }) => requestId)).toEqual(newestIds.slice(25));
    expect((await list('operator', { search: 'Gold', cursor: filtered.nextCursor })).statusCode).toBe(400);
  });

  it.each([
    ['malformed', 'not-a-uuid'],
    ['unknown', randomUUID()],
  ])('rejects a %s cursor as an invalid request', async (_label, cursor) => {
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [bitcoin] });
    const response = await list('operator', { cursor });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it.each([
    ['malformed', 'not-a-uuid'],
    ['URN-formatted', `urn:uuid:${randomUUID()}`],
  ])('rejects a %s request ID', async (label, invalidId) => {
    expect((await request(toSubject('deposit-id', label), 'GET', `${basePath}/${invalidId}`)).statusCode).toBe(400);
  });

  describe('signing deposits', () => {
    const poolId = fixture.depositPoolId;
    const input = { poolId, side: 'base' as const, amount: '2', slippageBps: 50 };
    const pool = {
      ...fixture.reserves,
      state: createContract('pool-state', fixture.stateCid, {}),
      baseDecimals: 6,
      quoteDecimals: 6,
    };
    const recorded = { ...fixture.allocations, updateId: 'update', ledgerOffset: 101, nodeId: 3 };
    const hash = randomBytes(32);
    const findPool = vi.mocked(deposits.findDepositPool, { partial: true });
    const requestQuote = (subject: string, amount = input.amount) =>
      request(subject, 'POST', basePath + '/quote', { ...input, amount });
    function depositRoutes(subject: string, requestId = randomUUID()) {
      const path = `${basePath}/${requestId}`;
      return {
        requestId,
        prepare: (quote: DepositQuote) => request(subject, 'PUT', path + '/prepare', quote),
        status: () => request(subject, 'GET', path),
        submit: (signature: string) => request(subject, 'POST', path + '/submit', { signature }),
      };
    }

    async function quoteSignerDeposit(subject: string) {
      const signer = await app.registerSigner(subject);
      const response = await requestQuote(subject);
      expect(response.statusCode).toBe(200);
      return { ...depositRoutes(subject), signer, quote: response.json<DepositQuote>() };
    }

    async function prepareSignerDeposit(subject: string) {
      const routes = await quoteSignerDeposit(subject);
      const response = await routes.prepare(routes.quote);
      expect(response.statusCode).toBe(200);
      const submit = (signature = routes.signer.signHash(hash)) => routes.submit(signature);
      return { ...routes, saved: response.json<DepositPreparation>(), submit };
    }

    beforeEach(() => {
      for (const method of Object.values(deposits)) method.mockReset();
      findPool.mockResolvedValue(pool);
      deposits.loadLedgerEnd.mockResolvedValue(100);
      vi.mocked(deposits.prepareDeposit, { partial: true, deep: true }).mockImplementation((_, { partyId, wallet }) => {
        const command = { partyId, synchronizerId, grantContractId: 'access' };
        if (wallet === 'cip103') return Promise.resolve({ wallet, command });
        const expiresAt = new Date(Date.now() + signingWindowMs).toISOString();
        const snap = { hash: hash.toString('base64'), preparedTransaction: randomUUID(), expiresAt };
        return Promise.resolve({ wallet, command, snap });
      });
    });

    it.each([
      ['zero', '0'],
      ['fractional zero', '0.000'],
      ['a negative amount', '-1'],
      ['scientific notation', '2e1'],
      ['too many decimal places', '0.00000000001'],
      ['too many integer digits', '10000000000000000000000000000'],
      ['a JSON number', 5],
    ] as const)('rejects %s as the quoted amount', async (label, amount) => {
      const response = await request(toSubject('deposit-amount', label), 'POST', basePath + '/quote', {
        ...input,
        amount,
      });
      expect(response.statusCode).toBe(400);
      expect(deposits.findDepositPool).not.toHaveBeenCalled();
    });

    it('rejects a trader account ID in the quote body', async () => {
      const spoofed = await request('alice', 'POST', basePath + '/quote', { ...input, traderAccountId: randomUUID() });
      expect(spoofed.statusCode).toBe(400);
      expect(deposits.findDepositPool).not.toHaveBeenCalled();
    });

    it.each([
      ['a revoked grant', undefined, '2', 403],
      ['an unfunded pool', { ...pool, lpTokenSupply: '0' }, '2', 409],
      ['an amount below token precision', pool, '0.0000001', 400],
    ] as const)('rejects %s on the verified party’s next quote', async (label, state, amount, code) => {
      const subject = toSubject('deposit-quote', label);
      const { signer, quote } = await quoteSignerDeposit(subject);
      expect(quote).toMatchObject({ input, stateCid: pool.state.contractId, expectedLpAmount: '3' });
      expect(Date.parse(quote.settlementDeadline)).toBeGreaterThan(Date.now());
      expect(deposits.findDepositPool).toHaveBeenCalledWith(signer.partyId, poolId);
      findPool.mockResolvedValue(state);
      expect((await requestQuote(subject, amount)).statusCode).toBe(code);
    });

    it.each([
      ['replaced state with the same reserves', {}, 'state-2'],
      ['changed LP minimum', { minLpOut: '0.01' }, pool.state.contractId],
      ['changed LP estimate', { expectedLpAmount: '4' }, pool.state.contractId],
      ['expired deadline', { settlementDeadline: '2020-01-01T00:00:00.000Z' }, pool.state.contractId],
    ] as const)('requires a new quote for a %s', async (label, changes, currentState) => {
      const { prepare, quote } = await quoteSignerDeposit(toSubject('deposit-review', label.toLowerCase()));
      findPool.mockResolvedValue({ ...pool, state: createContract('pool-state', currentState, {}) });
      expect((await prepare({ ...quote, ...changes })).statusCode).toBe(409);
      expect(deposits.prepareDeposit).not.toHaveBeenCalled();
    });

    it('takes no new deposit in a paused pool but submits one prepared before', async ({ onTestFinished }) => {
      const reviewed = await quoteSignerDeposit('deposit-paused-review');
      const signed = await prepareSignerDeposit('deposit-paused-signed');
      await savePoolPause(app.db, { poolId, paused: true });
      onTestFinished(async () => {
        await savePoolPause(app.db, { poolId, paused: false });
      });
      deposits.executeDeposit.mockResolvedValue(undefined);
      const responses = [
        await requestQuote('deposit-paused-review'),
        await reviewed.prepare(reviewed.quote),
        await signed.submit(),
      ];
      expect(responses.map((response) => response.statusCode)).toEqual([409, 409, 200]);
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
      expect(deposits.executeDeposit).toHaveBeenCalledOnce();
    });

    it('returns one saved preparation when two tabs prepare different transactions for the same request', async () => {
      const { prepare, quote } = await quoteSignerDeposit('deposit-race');
      const bothReady = Promise.withResolvers<number>();
      deposits.loadLedgerEnd.mockImplementation(() => {
        if (deposits.loadLedgerEnd.mock.calls.length === 2) bothReady.resolve(100);
        return bothReady.promise;
      });
      const [first, second] = await Promise.all([prepare(quote), prepare(quote)]);
      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(deposits.prepareDeposit).toHaveBeenCalledTimes(2);
      expect(second.json()).toEqual(first.json());
      expect((await prepare(quote)).json()).toEqual(first.json());
    });

    it('reuses the preparation after a wrong signature or lost reply and recovers its allocations after restart', async () => {
      const { signer, requestId, quote, saved, submit, prepare, status } =
        await prepareSignerDeposit('deposit-recovery');
      const command = { partyId: signer.partyId, grantContractId: 'access' };
      expect(saved).toMatchObject({ outcome: 'prepared', wallet: 'snap', requestId, quote, command });
      expect((await prepare(quote)).json()).toEqual(saved);
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
      const terms = { ...fixture.depositTerms, requestId, settlementDeadline: quote.settlementDeadline };
      expect(deposits.prepareDeposit.mock.lastCall?.[3]).toEqual(terms);
      const other = await app.approveSigner('deposit-other-key');
      const invalid = await submit(other.signHash(hash));
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json()).toMatchObject({ code: 'INVALID_PREPARATION_SIGNATURE' });
      expect(deposits.executeDeposit).not.toHaveBeenCalled();
      deposits.executeDeposit.mockRejectedValue(new Error('Lost participant reply'));
      expect((await submit()).json()).toEqual({ outcome: 'pending', requestId });
      await app.restart();
      expect((await depositRoutes('deposit-stranger', requestId).status()).statusCode).toBe(404);
      deposits.findDepositAllocations.mockResolvedValue(recorded);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId, result: queued });
      const query = { beginOffset: 100, preparation: saved, settlementId: toDepositSettlementId(terms) };
      expect(deposits.findDepositAllocations.mock.lastCall?.[0]).toEqual(query);
      const stored = app.db.selectFrom('deposit_requests').select('confirmation').where('id', '=', requestId);
      await expect(stored.executeTakeFirst()).resolves.toEqual({ confirmation: recorded });
      deposits.findDepositAllocations.mockClear();
      expect((await submit()).json()).toEqual({ outcome: 'confirmed', requestId, result: queued });
      expect(deposits.findDepositAllocations).not.toHaveBeenCalled();
      expect(deposits.executeDeposit).toHaveBeenCalledOnce();
    });

    it('rejects a stale party on submission', async () => {
      const { requestId, submit } = await prepareSignerDeposit(toSubject('deposit-stale', 'partyid'));
      // Onboarding cannot replace a verified party through HTTP. Model an older command in the private test schema.
      await app.db
        .updateTable('deposit_requests')
        .set({ preparation: sql`jsonb_set(preparation, ARRAY['preparation', 'command', 'partyId'], '"old"')` })
        .where('id', '=', requestId)
        .execute();
      expect((await submit()).statusCode).toBe(403);
      expect(deposits.executeDeposit).not.toHaveBeenCalled();
    });

    async function quoteLinkedDeposit(subject: string) {
      const { id, partyId } = await app.approveSigner(subject);
      const route = `/v1/onboardings/${id}/party`;
      app.ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 10 });
      const challenge = await request(subject, 'POST', route + '/challenge', { partyId });
      const { preparationId } = challenge.json<PartyChallenge>();
      app.ledger.hasPing.mockResolvedValue(true);
      app.ledger.issue.mockResolvedValue({ updateId: 'access', grants: [createGrantFor(poolId)] });
      const linked = await request(subject, 'POST', route + '/confirm', { preparationId });
      expect(linked.json()).toMatchObject({ verifiedPartyId: partyId });
      return (await requestQuote(subject)).json<DepositQuote>();
    }

    it('prepares for CIP-0103 and confirms only its ledger submission', async () => {
      const subject = 'deposit-linked';
      const quote = await quoteLinkedDeposit(subject);
      const { requestId, prepare, status, submit } = depositRoutes(subject);
      expect((await prepare(quote)).json()).toMatchObject({ wallet: 'cip103', requestId, quote, outcome: 'prepared' });
      expect((await submit('signed')).statusCode).toBe(403);
      deposits.findDepositAllocations.mockResolvedValue(recorded);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId, result: queued });
      expect((await submit('signed')).statusCode).toBe(403);
      expect(deposits.executeDeposit).not.toHaveBeenCalled();
    });

    it('keeps an expired Snap preparation pending until the participant passes its signing deadline', async () => {
      const { requestId, quote, prepare, status, saved } = await prepareSignerDeposit('deposit-snap-expiry');
      assert(saved.wallet === 'snap');
      await app.restart();
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(saved.snap.expiresAt));
      deposits.isRecordTimePast.mockResolvedValue(false);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'pending', requestId });
      deposits.isRecordTimePast.mockResolvedValue(true);
      expect((await status()).json()).toEqual({ outcome: 'expired', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'expired', requestId });
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
    });

    it('keeps an unsubmitted CIP-0103 preparation pending until the synchronizer passes the deadline and tolerance', async () => {
      const subject = 'deposit-linked-expiry';
      const quote = await quoteLinkedDeposit(subject);
      const { requestId, prepare, status } = depositRoutes(subject);
      await prepare(quote);
      const deadline = Date.parse(quote.settlementDeadline);
      const now = vi.spyOn(Date, 'now').mockReturnValue(deadline);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      expect(deposits.isRecordTimePast).not.toHaveBeenCalled();

      const recordDeadline = new Date(deadline + 60_000).toISOString();
      now.mockReturnValue(Date.parse(recordDeadline));
      deposits.isRecordTimePast.mockResolvedValue(false);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      deposits.isRecordTimePast.mockResolvedValue(true);
      expect((await status()).json()).toEqual({ outcome: 'expired', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'expired', requestId });
      expect(deposits.isRecordTimePast).toHaveBeenCalledWith(recordDeadline);
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
      now.mockRestore();
    });

    it.each([
      ['missing allocation', undefined, 409, { code: 'DEPOSIT_REJECTED' }],
      ['prior commit', recorded, 200, { outcome: 'confirmed' }],
    ] as const)('reconciles an explicit participant rejection against a %s', async (label, found, code, body) => {
      const { submit } = await prepareSignerDeposit(toSubject('deposit-rejected', label));
      deposits.findDepositAllocations.mockResolvedValueOnce(undefined).mockResolvedValue(found);
      deposits.executeDeposit.mockRejectedValue({ grpcCodeValue: grpcStatus.INVALID_ARGUMENT });
      const result = await submit();
      expect(result.statusCode).toBe(code);
      expect(result.json()).toMatchObject(body);
      expect(deposits.executeDeposit).toHaveBeenCalledOnce();
    });
  });
});
