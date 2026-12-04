import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { DepositRequest, DepositRequestPage, Profile } from '@canton-dex/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { hasDatabase, reviewablePool, useOnboardingApp } from '../onboarding/harness.js';

const basePath = '/v1/deposit-requests';
const bitcoin = reviewablePool('bitcoin-pool');
const gold = reviewablePool('gold-pool');
const deposit = { poolId: bitcoin.poolId, baseAmount: '1.50', quoteAmount: '45.25' };

describe.skipIf(!hasDatabase)('deposit requests', () => {
  const app = useOnboardingApp();
  const { request, anonymous, traderPools, operatorPools } = app;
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
    traderPools.mockResolvedValue([bitcoin, gold]);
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
    traderPools.mockReset().mockResolvedValue([]);
    const retried = await record('alice', requestId, input);
    expect(retried.statusCode).toBe(200);
    expect(retried.json()).toEqual(saved);
    expect(traderPools).not.toHaveBeenCalled();
  });

  it('rejects changed terms and other callers without revealing or replacing the recorded request', async () => {
    const requestId = randomUUID();
    const original = await record('alice', requestId);
    expect(original.statusCode).toBe(200);
    const equivalent = await record('alice', requestId, { ...deposit, baseAmount: '1.5000000000' });
    expect(equivalent.statusCode).toBe(200);
    expect(equivalent.json()).toEqual(original.json());
    const conflicts = await Promise.all([
      record('alice', requestId, { ...deposit, baseAmount: '1.51' }),
      record('alice', requestId, { ...deposit, quoteAmount: '45.26' }),
      record('alice', requestId, { ...deposit, poolId: gold.poolId }),
      record('bob', requestId),
    ]);
    for (const conflict of conflicts) {
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toEqual({
        status: 409,
        title: 'Conflict',
        detail: 'This deposit request ID is already in use',
      });
    }
    traderPools.mockResolvedValue([]);
    expect((await record('bob', requestId)).statusCode).toBe(403);
    expect((await record('alice', requestId)).json()).toEqual(original.json());
  });

  it('returns one request for concurrent retries and rejects one of two competing terms', async () => {
    async function race(requestId: string, competingQuoteAmount: string) {
      const ready = Promise.withResolvers<undefined>();
      let arrivals = 0;
      traderPools.mockImplementation(async () => {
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
    const first = reviewablePool(randomUUID());
    const second = reviewablePool(randomUUID());
    const firstId = randomUUID();
    const secondId = randomUUID();
    traderPools.mockResolvedValue([first, { ...second, hasPoolAccess: false }]);
    const firstResponse = await record('alice', firstId, { ...deposit, poolId: first.poolId });
    expect(firstResponse.statusCode).toBe(200);
    expect((await record('alice', secondId, { ...deposit, poolId: second.poolId })).statusCode).toBe(403);
    traderPools.mockResolvedValue([second]);
    const secondResponse = await record('bob', secondId, { ...deposit, poolId: second.poolId });
    expect(secondResponse.statusCode).toBe(200);
    expect((await list('alice')).statusCode).toBe(403);
    expect((await anonymous('GET', basePath)).statusCode).toBe(401);
    expect((await record('operator', randomUUID())).statusCode).toBe(403);

    operatorPools.mockResolvedValue([first]);
    expect((await list()).json()).toEqual({ items: [firstResponse.json()], nextCursor: null, pools: [first] });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
    operatorPools.mockResolvedValue([second]);
    expect((await list()).json()).toEqual({ items: [secondResponse.json()], nextCursor: null, pools: [second] });
    expect((await list('operator', { cursor: firstId })).statusCode).toBe(400);
    operatorPools.mockResolvedValue(null);
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [] });
    expect((await list('operator', { cursor: secondId })).statusCode).toBe(400);
  });

  it('pages by exact timestamp and ID through ties and a newer insert', async () => {
    const pool = reviewablePool(randomUUID());
    const tiedIds = Array.from({ length: 27 }, () => randomUUID()).sort();
    const olderId = randomUUID();
    operatorPools.mockResolvedValue([pool]);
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

  it('finds case-insensitive literal matches beyond the first page in current delegated pools', async () => {
    const newest = { ...reviewablePool(randomUUID()), name: 'Coffee/USDC' };
    const target = { ...reviewablePool(`pool-gold-${randomUUID()}`), name: 'Gold %_/USDC' };
    const hidden = { ...target, poolId: `pool-gold-${randomUUID()}` };
    const newestIds = Array.from({ length: 26 }, () => randomUUID()).sort();
    const targetId = randomUUID();
    operatorPools.mockResolvedValue([newest, target]);
    await seedRequests('alice', newest.poolId, newestIds, '2026-11-01T00:00:01Z');
    const traderAccountId = await seedRequests('bob', target.poolId, [targetId], '2026-11-01T00:00:00Z');
    await seedRequests('bob', hidden.poolId, [randomUUID()], '2026-11-01T00:00:02Z');

    const firstPage = (await list()).json<DepositRequestPage>();
    expect(firstPage.items.map(({ requestId }) => requestId)).toEqual(newestIds.slice(0, 25));
    for (const search of [targetId.toUpperCase(), traderAccountId.toUpperCase(), '  POOL-GOLD  ', 'gOlD %_']) {
      const response = await list('operator', { search });
      expect(response.statusCode).toBe(200);
      const page = response.json<DepositRequestPage>();
      expect(page.items.map(({ requestId }) => requestId)).toEqual([targetId]);
      expect(page.nextCursor).toBeNull();
      expect(page.pools).toEqual([newest, target]);
    }

    const filtered = (await list('operator', { search: 'coffee' })).json<DepositRequestPage>();
    assert(filtered.nextCursor);
    const tail = await list('operator', { search: 'COFFEE', cursor: filtered.nextCursor });
    expect(tail.statusCode).toBe(200);
    expect(tail.json<DepositRequestPage>().items.map(({ requestId }) => requestId)).toEqual(newestIds.slice(25));
    expect((await list('operator', { search: 'Gold', cursor: filtered.nextCursor })).statusCode).toBe(400);
  });

  it('rejects malformed and unknown cursors as invalid requests', async () => {
    operatorPools.mockResolvedValue([bitcoin]);
    for (const cursor of ['not-a-uuid', randomUUID()]) {
      const response = await list('operator', { cursor });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    }
  });

  it('validates positive decimal strings and rejects identity fields in the body', async () => {
    const requestId = randomUUID();
    for (const baseAmount of ['0', '0.000', '-1', '2e1', '0.00000000001', '10000000000000000000000000000', 5]) {
      expect((await request('alice', 'PUT', `${basePath}/${requestId}`, { ...deposit, baseAmount })).statusCode).toBe(
        400,
      );
    }
    const spoofed = await request('alice', 'PUT', `${basePath}/${requestId}`, {
      ...deposit,
      traderAccountId: randomUUID(),
    });
    expect(spoofed.statusCode).toBe(400);
    for (const invalidId of ['not-a-uuid', `urn:uuid:${requestId}`]) {
      expect((await record('alice', invalidId)).statusCode).toBe(400);
    }
    expect(traderPools).not.toHaveBeenCalled();
  });
});
