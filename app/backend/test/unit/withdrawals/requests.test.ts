import { randomUUID } from 'node:crypto';
import type { Profile, WithdrawalRequest, WithdrawalRequestPage } from '@canton-dex/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';

const basePath = '/v1/withdrawal-requests';
const bitcoin = createReviewablePool('bitcoin-pool');
const gold = createReviewablePool('gold-pool');
const withdrawal = { poolId: bitcoin.poolId, lpAmount: '7.5055534994', toleranceBps: 50 };
const conflictProblem = { status: 409, title: 'Conflict', detail: 'This withdrawal request ID is already in use' };

describe.skipIf(!hasDatabase)('withdrawal requests', () => {
  const app = useOnboardingApp();
  const { request, requestAnonymously, listTraderPools, loadOperatorPools } = app;
  const record = (trader: string, requestId: string, payload: object = withdrawal) =>
    request(trader, 'PUT', `${basePath}/${requestId}`, payload);
  const list = (operator = 'operator', query: Record<string, string> = {}) => {
    const params = new URLSearchParams(query);
    return request(operator, 'GET', params.size ? `${basePath}?${params.toString()}` : basePath);
  };

  beforeEach(() => {
    listTraderPools.mockResolvedValue([bitcoin, gold]);
  });

  it('records once as unsigned and returns the original request after a restart', async () => {
    const requestId = randomUUID();
    const response = await record('withdraw-alice', requestId);
    expect(response.statusCode).toBe(200);
    const saved = response.json<WithdrawalRequest>();
    const profile = (await request('withdraw-alice', 'GET', '/v1/me')).json<Profile>();
    expect(saved).toEqual({
      ...withdrawal,
      requestId,
      traderAccountId: profile.accountId,
      status: 'UNSIGNED',
      createdAt: saved.createdAt,
    });
    expect(saved.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

    await app.restart();
    listTraderPools.mockReset().mockResolvedValue([]);
    const retried = await record('withdraw-alice', requestId);
    expect(retried.json()).toEqual(saved);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it.each([
    ['different LP amount', { lpAmount: '7.5' }],
    ['different tolerance', { toleranceBps: 100 }],
    ['different pool', { poolId: gold.poolId }],
  ] as const)('rejects a retry with a %s and keeps the original request', async (label, changes) => {
    const trader = toSubject('withdraw-conflict', label);
    const requestId = randomUUID();
    const original = await record(trader, requestId);
    expect(original.statusCode).toBe(200);
    const conflict = await record(trader, requestId, { ...withdrawal, ...changes });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual(conflictProblem);
    expect((await record(trader, requestId)).json()).toEqual(original.json());
  });

  it('keeps another trader from replacing a request', async () => {
    const requestId = randomUUID();
    const original = await record('withdraw-owner', requestId);
    expect(original.statusCode).toBe(200);
    expect((await record('withdraw-intruder', requestId)).json()).toEqual(conflictProblem);
    listTraderPools.mockResolvedValue([]);
    expect((await record('withdraw-intruder', requestId)).statusCode).toBe(403);
  });

  it('requires a trader grant for new requests and scopes reads to active delegated pools', async () => {
    const first = createReviewablePool(randomUUID());
    const second = createReviewablePool(randomUUID());
    const firstId = randomUUID();
    listTraderPools.mockResolvedValue([first, { ...second, hasPoolAccess: false }]);
    const firstResponse = await record('withdraw-scope', firstId, { ...withdrawal, poolId: first.poolId });
    expect(firstResponse.statusCode).toBe(200);
    expect((await record('withdraw-scope', randomUUID(), { ...withdrawal, poolId: second.poolId })).statusCode).toBe(
      403,
    );
    expect((await list('withdraw-scope')).statusCode).toBe(403);
    expect((await requestAnonymously('GET', basePath)).statusCode).toBe(401);
    expect((await record('operator', randomUUID())).statusCode).toBe(403);

    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [first] });
    expect((await list()).json()).toEqual({ items: [firstResponse.json()], nextCursor: null, pools: [first] });
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [second] });
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [second] });
    expect((await list('operator', { cursor: firstId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue(NOT_DELEGATED);
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [] });
  });

  it('pages newest first and finds a request by ID', async () => {
    const pool = createReviewablePool(randomUUID());
    listTraderPools.mockResolvedValue([pool]);
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [pool] });
    const ids = Array.from({ length: 26 }, () => randomUUID());
    for (const id of ids) await record('withdraw-pager', id, { ...withdrawal, poolId: pool.poolId });

    const first = (await list()).json<WithdrawalRequestPage>();
    expect(first.items.map(({ requestId }) => requestId)).toEqual(ids.slice(1).reverse());
    expect(first.nextCursor).toBe(ids[1]);
    const second = (await list('operator', { cursor: first.nextCursor ?? '' })).json<WithdrawalRequestPage>();
    expect(second.items.map(({ requestId }) => requestId)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();
    const found = (await list('operator', { search: ids[3]?.toUpperCase() ?? '' })).json<WithdrawalRequestPage>();
    expect(found.items.map(({ requestId }) => requestId)).toEqual([ids[3]]);
  });

  it.each([
    ['zero LP', { lpAmount: '0' }],
    ['a negative LP amount', { lpAmount: '-1' }],
    ['eleven decimal places', { lpAmount: '0.00000000001' }],
    ['scientific notation', { lpAmount: '2e1' }],
    ['a JSON number', { lpAmount: 5 }],
    ['a negative tolerance', { toleranceBps: -1 }],
    ['a tolerance above the maximum', { toleranceBps: 5001 }],
    ['a fractional tolerance', { toleranceBps: 0.5 }],
    ['a tolerance as text', { toleranceBps: '50' }],
    ['a trader account ID in the body', { traderAccountId: randomUUID() }],
  ] as const)('rejects %s and records nothing', async (label, changes) => {
    const response = await record(toSubject('withdraw-input', label), randomUUID(), { ...withdrawal, ...changes });
    expect(response.statusCode).toBe(400);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed', 'not-a-uuid'],
    ['URN-formatted', `urn:uuid:${randomUUID()}`],
  ])('rejects a %s request ID', async (label, invalidId) => {
    expect((await record(toSubject('withdraw-id', label), invalidId)).statusCode).toBe(400);
    expect(listTraderPools).not.toHaveBeenCalled();
  });
});
