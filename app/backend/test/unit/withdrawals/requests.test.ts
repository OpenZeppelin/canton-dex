import { randomBytes, randomUUID } from 'node:crypto';
import {
  toWithdrawalSettlementId,
  type Profile,
  type WithdrawalPreparation,
  type WithdrawalQuote,
  type WithdrawalRequest,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import { withdrawalLedger } from '../../../src/withdrawals/withdrawal-ledger.js';
import * as fixture from '../../deposit-fixture.js';
import {
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';

vi.mock(import('../../../src/withdrawals/withdrawal-ledger.js'));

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
      status: 'unsigned',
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
    expect(first.items.map(({ requestId }) => requestId)).toEqual(ids.slice(1).toReversed());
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

  describe('signing withdrawals', () => {
    const withdrawals = vi.mocked(withdrawalLedger, true);
    const poolId = fixture.depositPoolId;
    const input = { poolId, lpAmount: '15', toleranceBps: 50 };
    const pool = { ...fixture.reserves, stateCid: fixture.stateCid, baseDecimals: 6, quoteDecimals: 6 };
    const evidence = { ...fixture.allocations, updateId: 'update', ledgerOffset: 101, nodeId: 3 };
    const hash = randomBytes(32);
    const findPool = vi.mocked(withdrawals.findWithdrawalPool, { partial: true });
    const requestQuote = (subject: string, changes: object = {}) =>
      request(subject, 'POST', basePath + '/quote', { ...input, ...changes });
    function withdrawalRoutes(subject: string, requestId = randomUUID()) {
      const path = `${basePath}/${requestId}`;
      return {
        requestId,
        prepare: (quote: WithdrawalQuote) => request(subject, 'PUT', path + '/prepare', quote),
        status: () => request(subject, 'GET', path),
        submit: (signature: string) => request(subject, 'POST', path + '/submit', { signature }),
      };
    }

    async function prepareSignerWithdrawal(subject: string) {
      const signer = await app.registerSigner(subject);
      const quote = (await requestQuote(subject)).json<WithdrawalQuote>();
      const routes = withdrawalRoutes(subject);
      const response = await routes.prepare(quote);
      expect(response.statusCode).toBe(200);
      const submit = (signature = signer.signHash(hash)) => routes.submit(signature);
      return { ...routes, signer, quote, saved: response.json<WithdrawalPreparation>(), submit };
    }

    beforeEach(() => {
      for (const method of Object.values(withdrawals)) method.mockReset();
      findPool.mockResolvedValue(pool);
      withdrawals.loadWithdrawalOffset.mockResolvedValue(100);
      withdrawals.executeWithdrawal.mockResolvedValue(undefined);
      vi.mocked(withdrawals.prepareWithdrawal, { partial: true, deep: true }).mockImplementation(
        (_, { partyId, synchronizerId, wallet }) => {
          const command = { partyId, synchronizerId, grantContractId: 'access' };
          if (wallet === 'cip103') return Promise.resolve({ wallet, command });
          const expiresAt = new Date(Date.now() + signingWindowMs).toISOString();
          const snap = { hash: hash.toString('base64'), preparedTransaction: randomUUID(), expiresAt };
          return Promise.resolve({ wallet, command, holdings: { lpHoldingCid: 'lp' }, snap });
        },
      );
    });

    it.each([
      ['POST', `${basePath}/quote`],
      ['PUT', `${basePath}/${randomUUID()}/prepare`],
      ['POST', `${basePath}/${randomUUID()}/submit`],
      ['GET', `${basePath}/${randomUUID()}`],
    ] as const)('answers 401 to an anonymous %s %s and 403 to an operator', async (method, url) => {
      expect((await requestAnonymously(method, url)).statusCode).toBe(401);
      expect((await request('operator', method, url, method === 'GET' ? undefined : {})).statusCode).toBe(403);
      expect(withdrawals.findWithdrawalPool).not.toHaveBeenCalled();
    });

    it('quotes the payouts and their minima, then locks the signed LP once and reports it confirmed', async () => {
      const subject = 'withdraw-signer';
      const { requestId, quote, saved, submit, status, prepare } = await prepareSignerWithdrawal(subject);
      expect(quote).toMatchObject({
        input,
        stateCid: fixture.stateCid,
        baseAmount: '10',
        quoteAmount: '30',
        minBaseOut: '9.95',
        minQuoteOut: '29.85',
      });
      expect(saved).toMatchObject({ outcome: 'prepared', wallet: 'snap', requestId, quote });
      const terms = {
        requestId,
        lpAmount: '15',
        minBaseOut: '9.95',
        minQuoteOut: '29.85',
        settlementDeadline: quote.settlementDeadline,
      };
      expect(withdrawals.prepareWithdrawal.mock.lastCall?.[3]).toEqual(terms);
      expect((await prepare(quote)).json()).toEqual(saved);
      expect(withdrawals.prepareWithdrawal).toHaveBeenCalledOnce();

      withdrawals.findWithdrawalAllocations.mockResolvedValueOnce(undefined).mockResolvedValue(evidence);
      expect((await submit()).json()).toEqual({ outcome: 'confirmed', requestId });
      expect(withdrawals.executeWithdrawal).toHaveBeenCalledOnce();
      const query = { beginOffset: 100, preparation: saved, settlementId: toWithdrawalSettlementId(terms) };
      expect(withdrawals.findWithdrawalAllocations.mock.lastCall?.[0]).toEqual(query);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId });
      loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [createReviewablePool(poolId)] });
      expect((await list()).json<WithdrawalRequestPage>().items).toMatchObject([
        { requestId, lpAmount: '15', toleranceBps: 50, status: 'confirmed' },
      ]);
    });

    it.each([
      ['a revoked grant', 'revoked', {}, undefined, 403],
      ['an LP amount above the supply', 'supply', { lpAmount: '151' }, pool, 400],
      ['an LP amount that redeems to nothing', 'dust', { lpAmount: '0.0000000001' }, pool, 400],
      ['a pool without LP supply', 'empty', {}, { ...pool, lpTokenSupply: '0' }, 409],
    ] as const)('refuses to quote %s', async (_label, name, changes, state, code) => {
      const subject = toSubject('withdraw-quote', name);
      await app.registerSigner(subject);
      findPool.mockResolvedValue(state);
      expect((await requestQuote(subject, changes)).statusCode).toBe(code);
    });

    it.each([
      ['replaced state with the same reserves', 'state', {}, 'state-2'],
      ['lower minimum', 'minimum', { minBaseOut: '9' }, fixture.stateCid],
      ['higher estimate', 'estimate', { quoteAmount: '31' }, fixture.stateCid],
    ] as const)('requires a new quote for a %s', async (_label, name, changes, currentState) => {
      const subject = toSubject('withdraw-review', name);
      await app.registerSigner(subject);
      const quote = (await requestQuote(subject)).json<WithdrawalQuote>();
      findPool.mockResolvedValue({ ...pool, stateCid: currentState });
      const response = await withdrawalRoutes(subject).prepare({ ...quote, ...changes });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'WITHDRAWAL_QUOTE_CHANGED' });
      expect(withdrawals.prepareWithdrawal).not.toHaveBeenCalled();
    });

    it('asks for a new quote when Canton rejects a signed withdrawal that never committed', async () => {
      const { submit } = await prepareSignerWithdrawal('withdraw-rejected');
      withdrawals.executeWithdrawal.mockRejectedValue({ grpcCodeValue: grpcStatus.INVALID_ARGUMENT });
      const response = await submit();
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'WITHDRAWAL_REJECTED' });
    });
  });
});
