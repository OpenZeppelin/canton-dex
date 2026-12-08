import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  toDepositSettlementId,
  type DepositPreparation,
  type DepositQuote,
  type DepositRequest,
  type DepositRequestPage,
  type PartyChallenge,
  type Profile,
} from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import { depositLedger } from '../../../src/deposit-requests/deposit-ledger.js';
import * as fixture from '../../deposit-fixture.js';
import {
  createGrantFor,
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';

vi.mock(import('../../../src/deposit-requests/deposit-ledger.js'));

const basePath = '/v1/deposit-requests';
const bitcoin = createReviewablePool('bitcoin-pool');
const gold = createReviewablePool('gold-pool');
const deposit = { poolId: bitcoin.poolId, baseAmount: '1.50', quoteAmount: '45.25' };
const conflictProblem = { status: 409, title: 'Conflict', detail: 'This deposit request ID is already in use' };

describe.skipIf(!hasDatabase)('deposit requests', () => {
  const deposits = vi.mocked(depositLedger, true);
  const app = useOnboardingApp();
  const { request, requestAnonymously, listTraderPools, loadOperatorPools } = app;
  const record = (trader: string, requestId: string, payload = deposit) =>
    request(trader, 'PUT', `${basePath}/${requestId}`, payload);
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
          created_at: createdAt,
        })),
      )
      .execute();
    return accountId;
  }

  beforeEach(() => {
    listTraderPools.mockResolvedValue([bitcoin, gold]);
  });

  it('records once with full precision and returns the original request after a restart', async () => {
    const requestId = randomUUID();
    const amounts = { baseAmount: '9999999999999999999999999999.9999999999', quoteAmount: '0.0000000001' };
    const input = { ...deposit, ...amounts };
    const response = await record('alice', requestId, input);
    expect(response.statusCode).toBe(200);
    const saved = response.json<DepositRequest>();
    const profile = (await request('alice', 'GET', '/v1/me')).json<Profile>();
    expect(saved.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(saved).toEqual({
      requestId,
      traderAccountId: profile.accountId,
      poolId: bitcoin.poolId,
      createdAt: saved.createdAt,
      status: 'unsigned',
      ...amounts,
    });

    await app.restart();
    listTraderPools.mockReset().mockResolvedValue([]);
    const retried = await record('alice', requestId, input);
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual(saved);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it.each([
    ['different base amount', { baseAmount: '1.51' }],
    ['different quote amount', { quoteAmount: '45.26' }],
    ['different pool', { poolId: gold.poolId }],
  ] as const)('rejects a retry with a %s and keeps the original request', async (label, changes) => {
    const trader = toSubject('deposit-conflict', label);
    const requestId = randomUUID();
    const original = await record(trader, requestId);
    expect(original.statusCode).toBe(200);
    const conflict = await record(trader, requestId, { ...deposit, ...changes });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual(conflictProblem);
    expect((await record(trader, requestId)).json()).toEqual(original.json());
  });

  it('accepts equivalent amounts and keeps another trader from replacing the request', async () => {
    const requestId = randomUUID();
    const original = await record('alice', requestId);
    expect(original.statusCode).toBe(200);
    const equivalent = await record('alice', requestId, { ...deposit, baseAmount: '1.5000000000' });
    expect(equivalent.statusCode).toBe(200);
    expect(equivalent.json()).toEqual(original.json());
    const conflict = await record('bob', requestId);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual(conflictProblem);
    listTraderPools.mockResolvedValue([]);
    expect((await record('bob', requestId)).statusCode).toBe(403);
    expect((await record('alice', requestId)).json()).toEqual(original.json());
  });

  it('returns one request for concurrent retries and rejects one of two competing terms', async () => {
    async function race(requestId: string, competingQuoteAmount: string) {
      const ready = Promise.withResolvers<undefined>();
      let arrivals = 0;
      listTraderPools.mockImplementation(async () => {
        arrivals++;
        if (arrivals === 2) ready.resolve(undefined);
        await ready.promise;
        return [bitcoin];
      });
      return Promise.all([
        record('alice', requestId),
        record('alice', requestId, { ...deposit, quoteAmount: competingQuoteAmount }),
      ]);
    }

    const [first, second] = await race(randomUUID(), deposit.quoteAmount);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(second.json()).toEqual(first.json());

    const competingId = randomUUID();
    const results = await race(competingId, '99');
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const committed = results.find(({ statusCode }) => statusCode === 200);
    assert(committed);
    const winner = committed.json<DepositRequest>();
    expect((await record('alice', competingId, { ...deposit, quoteAmount: winner.quoteAmount })).json()).toEqual(
      winner,
    );
  });

  it('requires a trader grant for new requests and scopes reads to active delegated pools', async () => {
    const first = createReviewablePool(randomUUID());
    const second = createReviewablePool(randomUUID());
    const firstId = randomUUID();
    const secondId = randomUUID();
    listTraderPools.mockResolvedValue([first, { ...second, hasPoolAccess: false }]);
    const firstResponse = await record('alice', firstId, { ...deposit, poolId: first.poolId });
    expect(firstResponse.statusCode).toBe(200);
    expect((await record('alice', secondId, { ...deposit, poolId: second.poolId })).statusCode).toBe(403);
    listTraderPools.mockResolvedValue([second]);
    const secondResponse = await record('bob', secondId, { ...deposit, poolId: second.poolId });
    expect(secondResponse.statusCode).toBe(200);
    expect((await list('alice')).statusCode).toBe(403);
    expect((await requestAnonymously('GET', basePath)).statusCode).toBe(401);
    expect((await record('operator', randomUUID())).statusCode).toBe(403);

    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [first] });
    expect((await list()).json()).toEqual({ items: [firstResponse.json()], nextCursor: null, pools: [first] });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [second] });
    expect((await list()).json()).toEqual({ items: [secondResponse.json()], nextCursor: null, pools: [second] });
    expect((await list('operator', { cursor: firstId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue(NOT_DELEGATED);
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [] });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
  });

  it('pages by exact timestamp and ID through ties and a newer insert', async () => {
    const pool = createReviewablePool(randomUUID());
    const tiedIds = Array.from({ length: 27 }, () => randomUUID()).sort();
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
    const newestIds = Array.from({ length: 26 }, () => randomUUID()).sort();
    const targetId = randomUUID();
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [newest, target] });
    const trader = toSubject('deposit-search', label);
    await seedRequests(toSubject('newer', label), newest.poolId, newestIds, '2026-11-01T00:00:01Z');
    const traderAccountId = await seedRequests(trader, target.poolId, [targetId], '2026-11-01T00:00:00Z');
    await seedRequests(trader, hidden.poolId, [randomUUID()], '2026-11-01T00:00:02Z');
    return { pools: [newest, target], newestIds, targetId, traderAccountId };
  }

  it.each(['request ID', 'trader account', 'pool ID', 'pool name'] as const)(
    'finds literal case-insensitive matches on the %s beyond the first page in delegated pools',
    async (label) => {
      const { pools, targetId, traderAccountId } = await seedSearch(label);
      const search = {
        'request ID': targetId.toUpperCase(),
        'trader account': traderAccountId.toUpperCase(),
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
    ['zero', '0'],
    ['fractional zero', '0.000'],
    ['a negative amount', '-1'],
    ['scientific notation', '2e1'],
    ['too many decimal places', '0.00000000001'],
    ['too many integer digits', '10000000000000000000000000000'],
    ['a JSON number', 5],
  ] as const)('rejects %s as the base amount', async (label, baseAmount) => {
    const response = await request(toSubject('deposit-amount', label), 'PUT', `${basePath}/${randomUUID()}`, {
      ...deposit,
      baseAmount,
    });
    expect(response.statusCode).toBe(400);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it.each([
    ['the base amount', { baseAmount: '1.5000001' }],
    ['the quote amount', { quoteAmount: '45.255' }],
  ] as const)('rejects %s when it is finer than its token and records nothing', async (label, changes) => {
    const pool = { ...createReviewablePool(randomUUID()), baseDecimals: 6, quoteDecimals: 2 };
    listTraderPools.mockResolvedValue([pool]);
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [pool] });
    const trader = toSubject('deposit-precision', label);
    const requestId = randomUUID();
    const refused = await record(trader, requestId, { ...deposit, poolId: pool.poolId, ...changes });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    expect((await list()).json<DepositRequestPage>().items).toEqual([]);
    expect((await record(trader, requestId, { ...deposit, poolId: pool.poolId })).statusCode).toBe(200);
  });

  it('rejects a trader account ID in the deposit body', async () => {
    const spoofed = await request('alice', 'PUT', `${basePath}/${randomUUID()}`, {
      ...deposit,
      traderAccountId: randomUUID(),
    });
    expect(spoofed.statusCode).toBe(400);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed', 'not-a-uuid'],
    ['URN-formatted', `urn:uuid:${randomUUID()}`],
  ])('rejects a %s request ID', async (label, invalidId) => {
    expect((await record(toSubject('deposit-id', label), invalidId)).statusCode).toBe(400);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  describe('signing deposits', () => {
    const poolId = fixture.depositPoolId;
    const input = { poolId, side: 'base' as const, amount: '2', slippageBps: 50 };
    const pool = { ...fixture.reserves, stateCid: fixture.stateCid, baseDecimals: 6, quoteDecimals: 6 };
    const evidence = { ...fixture.allocations, updateId: 'update', ledgerOffset: 101, nodeId: 3 };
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
      deposits.loadDepositOffset.mockResolvedValue(100);
      vi.mocked(deposits.prepareDeposit, { partial: true, deep: true }).mockImplementation(
        (_, { partyId, synchronizerId, wallet }) => {
          const command = { partyId, synchronizerId, grantContractId: 'access' };
          if (wallet === 'cip103') return Promise.resolve({ wallet, command });
          const expiresAt = new Date(Date.now() + signingWindowMs).toISOString();
          const snap = { hash: hash.toString('base64'), preparedTransaction: randomUUID(), expiresAt };
          return Promise.resolve({ wallet, command, snap });
        },
      );
    });

    it.each([
      ['a revoked grant', undefined, '2', 403],
      ['an unfunded pool', { ...pool, lpTokenSupply: '0' }, '2', 409],
      ['an amount below token precision', pool, '0.0000001', 400],
    ] as const)('rejects %s on the verified party’s next quote', async (label, state, amount, code) => {
      const subject = toSubject('deposit-quote', label);
      const { signer, quote } = await quoteSignerDeposit(subject);
      expect(quote).toMatchObject({ input, stateCid: pool.stateCid, expectedLpAmount: '3' });
      expect(Date.parse(quote.settlementDeadline)).toBeGreaterThan(Date.now());
      expect(deposits.findDepositPool).toHaveBeenCalledWith(signer.partyId, poolId);
      findPool.mockResolvedValue(state);
      expect((await requestQuote(subject, amount)).statusCode).toBe(code);
    });

    it.each([
      ['replaced state with the same reserves', {}, 'state-2'],
      ['changed LP minimum', { minLpOut: '0.01' }, pool.stateCid],
      ['changed LP estimate', { expectedLpAmount: '4' }, pool.stateCid],
      ['expired deadline', { settlementDeadline: '2020-01-01T00:00:00.000Z' }, pool.stateCid],
    ] as const)('requires a new quote for a %s', async (label, changes, currentState) => {
      const { prepare, quote } = await quoteSignerDeposit(toSubject('deposit-review', label.toLowerCase()));
      findPool.mockResolvedValue({ ...pool, stateCid: currentState });
      expect((await prepare({ ...quote, ...changes })).statusCode).toBe(409);
      expect(deposits.prepareDeposit).not.toHaveBeenCalled();
    });

    it('returns one saved preparation when two tabs prepare different transactions for the same request', async () => {
      const { prepare, quote } = await quoteSignerDeposit('deposit-race');
      const bothReady = Promise.withResolvers<number>();
      deposits.loadDepositOffset.mockImplementation(() => {
        if (deposits.loadDepositOffset.mock.calls.length === 2) bothReady.resolve(100);
        return bothReady.promise;
      });
      const [first, second] = await Promise.all([prepare(quote), prepare(quote)]);
      expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
      expect(deposits.prepareDeposit).toHaveBeenCalledTimes(2);
      expect(second.json()).toEqual(first.json());
      expect((await prepare(quote)).json()).toEqual(first.json());
    });

    it('preserves an unsigned request with different amounts', async () => {
      const subject = 'deposit-unsigned';
      const { quote, prepare, status, requestId } = await quoteSignerDeposit(subject);
      listTraderPools.mockResolvedValue([createReviewablePool(poolId)]);
      const recordUnsigned = () => record(subject, requestId, { poolId, baseAmount: '7', quoteAmount: '21' });
      const original = await recordUnsigned();
      expect(original.json()).toMatchObject({ requestId, status: 'unsigned' });
      expect((await prepare(quote)).statusCode).toBe(409);
      expect((await status()).statusCode).toBe(404);
      expect((await recordUnsigned()).json()).toEqual(original.json());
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
      deposits.findDepositAllocations.mockResolvedValue(evidence);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId });
      const query = { beginOffset: 100, preparation: saved, settlementId: toDepositSettlementId(terms) };
      expect(deposits.findDepositAllocations.mock.lastCall?.[0]).toEqual(query);
      const stored = app.db.selectFrom('deposit_requests').select('confirmation').where('id', '=', requestId);
      await expect(stored.executeTakeFirst()).resolves.toEqual({ confirmation: evidence });
      deposits.findDepositAllocations.mockClear();
      expect((await submit()).json()).toEqual({ outcome: 'confirmed', requestId });
      expect(deposits.findDepositAllocations).not.toHaveBeenCalled();
      expect(deposits.executeDeposit).toHaveBeenCalledOnce();
    });

    it.each(['partyId', 'synchronizerId'])('rejects a stale %s on submission', async (field) => {
      const { requestId, submit } = await prepareSignerDeposit(toSubject('deposit-stale', field.toLowerCase()));
      // Onboarding cannot replace a verified party through HTTP. Model an older command in the private test schema.
      await app.db
        .updateTable('deposit_requests')
        .set({ preparation: sql`jsonb_set(preparation, ARRAY['preparation', 'command', ${field}::text], '"old"')` })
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
      deposits.findDepositAllocations.mockResolvedValue(evidence);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId });
      expect((await submit('signed')).statusCode).toBe(403);
      expect(deposits.executeDeposit).not.toHaveBeenCalled();
    });

    it('keeps an expired Snap preparation pending until the participant passes its signing deadline', async () => {
      const { requestId, quote, prepare, status, saved } = await prepareSignerDeposit('deposit-snap-expiry');
      assert(saved.wallet === 'snap');
      await app.restart();
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(saved.snap.expiresAt));
      deposits.hasRecordedAfter.mockResolvedValue(false);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'pending', requestId });
      deposits.hasRecordedAfter.mockResolvedValue(true);
      expect((await status()).json()).toEqual({ outcome: 'expired', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'expired', requestId });
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
    });

    it('keeps an unsubmitted CIP-0103 preparation pending until the synchronizer passes the deadline and tolerance', async () => {
      const subject = 'deposit-linked-expiry';
      const quote = await quoteLinkedDeposit(subject);
      const { requestId, prepare, status } = depositRoutes(subject);
      const prepared = (await prepare(quote)).json<DepositPreparation>();
      const deadline = Date.parse(quote.settlementDeadline);
      const now = vi.spyOn(Date, 'now').mockReturnValue(deadline);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      expect(deposits.hasRecordedAfter).not.toHaveBeenCalled();

      const recordDeadline = new Date(deadline + 60_000).toISOString();
      now.mockReturnValue(Date.parse(recordDeadline));
      deposits.hasRecordedAfter.mockResolvedValue(false);
      expect((await status()).json()).toEqual({ outcome: 'pending', requestId });
      deposits.hasRecordedAfter.mockResolvedValue(true);
      expect((await status()).json()).toEqual({ outcome: 'expired', requestId });
      expect((await prepare(quote)).json()).toEqual({ outcome: 'expired', requestId });
      expect(deposits.hasRecordedAfter).toHaveBeenCalledWith(prepared.command.synchronizerId, recordDeadline);
      expect(deposits.prepareDeposit).toHaveBeenCalledOnce();
      now.mockRestore();
    });

    it.each([
      ['missing allocation', undefined, 409, { code: 'DEPOSIT_REJECTED' }],
      ['prior commit', evidence, 200, { outcome: 'confirmed' }],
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
