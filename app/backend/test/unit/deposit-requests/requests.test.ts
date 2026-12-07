import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DepositRequest, DepositRequestPage, Profile } from '@canton-dex/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';

const basePath = '/v1/deposit-requests';
const bitcoin = createReviewablePool('bitcoin-pool');
const gold = createReviewablePool('gold-pool');
const deposit = { poolId: bitcoin.poolId, baseAmount: '1.50', quoteAmount: '45.25' };
const conflictProblem = { status: 409, title: 'Conflict', detail: 'This deposit request ID is already in use' };

describe.skipIf(!hasDatabase)('deposit requests', () => {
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
});
