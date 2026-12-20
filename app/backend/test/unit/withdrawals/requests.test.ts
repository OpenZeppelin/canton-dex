import { randomBytes, randomUUID } from 'node:crypto';
import {
  toWithdrawalSettlementId,
  type Profile,
  type WithdrawalPreparation,
  type WithdrawalQuote,
  type WithdrawalRequestPage,
} from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signingWindowMs } from '../../../src/canton/helpers.js';
import { venueSynchronizerId as synchronizerId } from '../../venue-fixture.js';
import { withdrawalLedger } from '../../../src/withdrawals/withdrawal-ledger.js';
import * as fixture from '../../deposit-fixture.js';
import { queued } from '../../settlement-fixture.js';
import {
  createReviewablePool,
  hasDatabase,
  NOT_DELEGATED,
  toSubject,
  useOnboardingApp,
} from '../onboarding/harness.js';
import { createContract } from '../../ledger-fixture.js';

vi.mock(import('../../../src/withdrawals/withdrawal-ledger.js'));

const basePath = '/v1/withdrawal-requests';
const withdrawal = { lpAmount: '7.5055534994', toleranceBps: 50 };

describe.skipIf(!hasDatabase)('withdrawal requests', () => {
  const app = useOnboardingApp();
  const { request, requestAnonymously, loadOperatorPools } = app;
  const list = (operator = 'operator', query: Record<string, string> = {}) => {
    const params = new URLSearchParams(query);
    return request(operator, 'GET', params.size ? `${basePath}?${params.toString()}` : basePath);
  };

  async function seedRequests(trader: string, poolId: string, requestIds: string[], createdAt: string) {
    const { accountId } = (await request(trader, 'GET', '/v1/me')).json<Profile>();
    await app.db
      .insertInto('withdrawal_requests')
      .values(
        requestIds.map((id) => ({
          id,
          trader_account_id: accountId,
          pool_id: poolId,
          lp_amount: withdrawal.lpAmount,
          tolerance_bps: withdrawal.toleranceBps,
          preparation: JSON.stringify({ preparation: { command: { partyId: `${trader}::venue` } } }),
          created_at: createdAt,
        })),
      )
      .execute();
    return accountId;
  }

  it('lists only the requests of active delegated pools, to operators alone', async () => {
    const first = createReviewablePool(randomUUID());
    const second = createReviewablePool(randomUUID());
    const firstId = randomUUID();
    const secondId = randomUUID();
    const accountId = await seedRequests('withdraw-alice', first.poolId, [firstId], '2026-11-01T00:00:00.5Z');
    await seedRequests('withdraw-bob', second.poolId, [secondId], '2026-11-01T00:00:00Z');
    await app.db.updateTable('withdrawal_requests').set({ confirmation: '{}' }).where('id', '=', firstId).execute();
    expect((await list('withdraw-alice')).statusCode).toBe(403);
    expect((await requestAnonymously('GET', basePath)).statusCode).toBe(401);

    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [first] });
    expect((await list()).json()).toEqual({
      items: [
        {
          requestId: firstId,
          traderAccountId: accountId,
          partyId: 'withdraw-alice::venue',
          poolId: first.poolId,
          ...withdrawal,
          createdAt: '2026-11-01T00:00:00.500Z',
          status: 'confirmed',
          result: queued,
        },
      ],
      nextCursor: null,
      pools: [first],
    });
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [second] });
    expect((await list()).json<WithdrawalRequestPage>().items).toMatchObject([
      { requestId: secondId, status: 'pending' },
    ]);
    expect((await list('operator', { cursor: firstId })).statusCode).toBe(400);
    loadOperatorPools.mockResolvedValue(NOT_DELEGATED);
    expect((await list()).json()).toEqual({ items: [], nextCursor: null, pools: [] });
  });

  it('pages newest first and finds a request by ID', async () => {
    const pool = createReviewablePool(randomUUID());
    loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [pool] });
    const ids = Array.from({ length: 26 }, () => randomUUID());
    for (const [index, id] of ids.entries())
      await seedRequests(
        'withdraw-pager',
        pool.poolId,
        [id],
        new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString(),
      );

    const first = (await list()).json<WithdrawalRequestPage>();
    expect(first.items.map(({ requestId }) => requestId)).toEqual(ids.slice(1).toReversed());
    expect(first.nextCursor).toBe(ids[1]);
    const second = (await list('operator', { cursor: first.nextCursor ?? '' })).json<WithdrawalRequestPage>();
    expect(second.items.map(({ requestId }) => requestId)).toEqual([ids[0]]);
    expect(second.nextCursor).toBeNull();
    const found = (await list('operator', { search: ids[3]?.toUpperCase() ?? '' })).json<WithdrawalRequestPage>();
    expect(found.items.map(({ requestId }) => requestId)).toEqual([ids[3]]);
  });

  describe('signing withdrawals', () => {
    const withdrawals = vi.mocked(withdrawalLedger, true);
    const poolId = fixture.depositPoolId;
    const input = { poolId, lpAmount: '15', toleranceBps: 50 };
    const pool = {
      ...fixture.reserves,
      state: createContract('pool-state', fixture.stateCid, {}),
      baseDecimals: 6,
      quoteDecimals: 6,
    };
    const recorded = { ...fixture.allocations, updateId: 'update', ledgerOffset: 101, nodeId: 3 };
    const hash = randomBytes(32);
    const findPool = vi.mocked(withdrawals.findWithdrawalPool, { partial: true });
    const requestQuote = (subject: string, changes: object = {}) =>
      request(subject, 'POST', basePath + '/quote', { ...input, ...changes });
    function withdrawalRoutes(subject: string, requestId: string = randomUUID()) {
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
      withdrawals.loadLedgerEnd.mockResolvedValue(100);
      withdrawals.executeWithdrawal.mockResolvedValue(undefined);
      vi.mocked(withdrawals.prepareWithdrawal, { partial: true, deep: true }).mockImplementation(
        (_, { partyId, wallet }) => {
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

      withdrawals.findWithdrawalAllocations.mockResolvedValueOnce(undefined).mockResolvedValue(recorded);
      expect((await submit()).json()).toEqual({ outcome: 'confirmed', requestId, result: queued });
      expect(withdrawals.executeWithdrawal).toHaveBeenCalledOnce();
      const query = { beginOffset: 100, preparation: saved, settlementId: toWithdrawalSettlementId(terms) };
      expect(withdrawals.findWithdrawalAllocations.mock.lastCall?.[0]).toEqual(query);
      expect((await status()).json()).toEqual({ outcome: 'confirmed', requestId, result: queued });
      loadOperatorPools.mockResolvedValue({ outcome: 'delegated', pools: [createReviewablePool(poolId)] });
      const { partyId } = saved.command;
      const page = (await list('operator', { search: partyId })).json<WithdrawalRequestPage>();
      expect(page.items).toMatchObject([
        { requestId, partyId, lpAmount: '15', toleranceBps: 50, status: 'confirmed', result: queued },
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
      findPool.mockResolvedValue({ ...pool, state: createContract('pool-state', currentState, {}) });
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
    ] as const)('refuses to quote %s before reading the pool', async (label, changes) => {
      expect((await requestQuote(toSubject('withdraw-input', label), changes)).statusCode).toBe(400);
      expect(withdrawals.findWithdrawalPool).not.toHaveBeenCalled();
    });

    it.each([
      ['malformed', 'not-a-uuid'],
      ['URN-formatted', `urn:uuid:${randomUUID()}`],
    ])('rejects a %s request ID', async (label, invalidId) => {
      expect((await withdrawalRoutes(toSubject('withdraw-id', label), invalidId).status()).statusCode).toBe(400);
    });
  });
});
