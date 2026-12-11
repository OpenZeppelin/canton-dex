/**
 * The operator pauses a pool, so the requests Canton records wait while the scenario arranges what the pool meets. A
 * paused pool gives no quote or preparation, so the traders sign their requests first and submit them once it is paused.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { LiquidityRequestKind, LiquidityRequestResult, PoolSummary } from '@canton-dex/client';
import { decimalToUnits, MAX_SETTLEMENT_DEFERRALS, unitsToDecimal } from '@canton-dex/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DEFERRAL_SECONDS } from '../backend/src/settlements/store.js';
import { seedTestPool } from './pools.js';
import {
  expectProblem,
  listLockedBalances,
  quoteDeposit,
  quoteWithdrawal,
  registerFundedTrader,
  settlementTimeoutMs,
  signDeposit,
  signInAsOperator,
  signWithdrawal,
  submitSignedDeposit,
  type FundedTrader,
  type Session,
} from './stack.js';

/** The backend polls every second, so it would settle an unpaused pool's requests within this window. */
const pausedPollWindowMs = 5_000;
/** Every deferral of a request, then the attempt that skips it and the return of its funds. */
const deferralTimeoutMs = MAX_SETTLEMENT_DEFERRALS * DEFERRAL_SECONDS * 1_000 + 2 * settlementTimeoutMs;
const deferralPollIntervalMs = 2_000;
const zeroToleranceBps = 0;
const registrationTimeoutMs = 60_000;
/** Trader registrations, then a settled deposit, a settled withdrawal and the deposit the pool defers and skips. */
const scenarioTimeoutMs = registrationTimeoutMs + 3 * settlementTimeoutMs + deferralTimeoutMs;

let operator: Session;
let pool: PoolSummary;
let removePool = () => Promise.resolve();

beforeAll(async () => {
  const seeded = await seedTestPool(await signInAsOperator());
  pool = seeded.pool;
  // The pause keeps the backend away from requests a failed scenario left, which the archived pool cannot settle.
  removePool = async () => {
    await (await signInAsOperator()).client.admin.pausePool(pool.poolId);
    await seeded.archive();
  };
});

// Keycloak's access tokens last five minutes, shorter than this file runs.
beforeEach(async () => {
  operator = await signInAsOperator();
});

afterAll(() => removePool());

const registerTrader = () =>
  registerFundedTrader(operator, pool.poolId, [
    { instrumentId: pool.baseSymbol, amount: '0.2' },
    { instrumentId: pool.quoteSymbol, amount: '30000' },
  ]);

interface SubmittedRequest {
  trader: FundedTrader;
  kind: LiquidityRequestKind;
  requestId: string;
}

async function deposit(trader: FundedTrader, amount: string): Promise<SubmittedRequest> {
  const requestId = await submitSignedDeposit(trader, await quoteDeposit(trader, pool, amount));
  return { trader, kind: 'deposit', requestId };
}

/** A request the trader signed. `submit` hands it to Canton, which records it also in a paused pool. */
interface SignedRequest extends SubmittedRequest {
  submit: () => Promise<unknown>;
}

async function signDepositRequest(trader: FundedTrader, amount: string, toleranceBps?: number): Promise<SignedRequest> {
  const requestId = randomUUID();
  const { signature } = await signDeposit(trader, requestId, await quoteDeposit(trader, pool, amount, toleranceBps));
  const submit = () => trader.client.depositRequests.submitDeposit(requestId, { signature });
  return { trader, kind: 'deposit', requestId, submit };
}

async function signWithdrawalRequest(trader: FundedTrader, lpAmount: string): Promise<SignedRequest> {
  const requestId = randomUUID();
  const { signature } = await signWithdrawal(trader, requestId, await quoteWithdrawal(trader, pool, lpAmount));
  const submit = () => trader.client.withdrawalRequests.submitWithdrawal(requestId, { signature });
  return { trader, kind: 'withdrawal', requestId, submit };
}

/** Submits the requests one after another, so Canton records them in this order. */
async function submitInOrder(requests: readonly SignedRequest[]) {
  for (const request of requests) await request.submit();
}

/** The request as its trader reads it. */
const reconcile = ({ trader, kind, requestId }: SubmittedRequest) =>
  kind === 'deposit'
    ? trader.client.depositRequests.reconcileDeposit(requestId)
    : trader.client.withdrawalRequests.reconcileWithdrawal(requestId);

/** Waits until the request's result has the outcome, and returns that result. */
async function waitForResult<O extends LiquidityRequestResult['outcome']>(request: SubmittedRequest, outcome: O) {
  let result: LiquidityRequestResult | undefined;
  await expect
    .poll(
      async () => {
        const status = await reconcile(request);
        result = status.outcome === 'confirmed' ? status.result : undefined;
        return result?.outcome;
      },
      { timeout: settlementTimeoutMs },
    )
    .toBe(outcome);
  // The last poll read a result with this outcome, which TypeScript cannot narrow by a generic.
  return result as Extract<LiquidityRequestResult, { outcome: O }>;
}

const loadSettledAt = async (request: SubmittedRequest) =>
  Date.parse((await waitForResult(request, 'settled')).settledAt);

/** Deposits for the trader and returns the LP tokens the deposit minted. */
const depositForLp = async (trader: FundedTrader) =>
  decimalToUnits((await waitForResult(await deposit(trader, '0.1'), 'settled')).lpAmount);

describe('a paused pool', () => {
  it(
    'records requests without settling them, then settles them in arrival order across kinds once resumed',
    async () => {
      const { poolId } = pool;
      const [provider, first, last] = await Promise.all([registerTrader(), registerTrader(), registerTrader()]);
      const lp = await depositForLp(provider);
      const requests = [
        await signDepositRequest(first, '0.01'),
        await signWithdrawalRequest(provider, unitsToDecimal(lp / 2n)),
        await signDepositRequest(last, '0.01'),
      ];

      await expect(operator.client.admin.pausePool(poolId)).resolves.toEqual({ poolId, paused: true });
      expect(await first.client.pools.listPools()).toContainEqual(expect.objectContaining({ poolId, paused: true }));
      await expectProblem(() => quoteDeposit(first, pool, '0.01'), 409);
      await submitInOrder(requests);
      await setTimeout(pausedPollWindowMs);
      expect(await Promise.all(requests.map(reconcile))).toMatchObject(
        requests.map(() => ({ outcome: 'confirmed', result: { outcome: 'queued' } })),
      );

      await expect(operator.client.admin.resumePool(poolId)).resolves.toEqual({ poolId, paused: false });
      const settledAt = await Promise.all(requests.map(loadSettledAt));
      // The withdrawal between the deposits splits them into three attempts, settled one after another.
      expect(new Set(settledAt).size).toBe(requests.length);
      expect(settledAt).toEqual(settledAt.toSorted((left, right) => left - right));
    },
    scenarioTimeoutMs,
  );

  it(
    'defers a deposit that the price left outside its limits, then returns its funds once the pool skips it',
    async () => {
      const { poolId } = pool;
      const [provider, trader] = await Promise.all([registerTrader(), registerTrader()]);
      const lp = await depositForLp(provider);
      // Each payout rounds down on its own token's grid, so the withdrawal moves the pool's price a little.
      const withdrawal = await signWithdrawalRequest(provider, unitsToDecimal(lp / 3n));
      // With zero tolerance, the deposit accepts only the price both requests were quoted at.
      const exactDeposit = await signDepositRequest(trader, '0.01', zeroToleranceBps);

      await operator.client.admin.pausePool(poolId);
      await submitInOrder([withdrawal, exactDeposit]);
      await operator.client.admin.resumePool(poolId);

      await loadSettledAt(withdrawal);
      const { cause, deferrals } = await waitForResult(exactDeposit, 'deferred');
      expect(deferrals).toBe(1);
      expect(['BelowMinLpOut', 'RatioOutOfBand']).toContain(cause);
      await expect
        .poll(() => reconcile(exactDeposit), { timeout: deferralTimeoutMs, interval: deferralPollIntervalMs })
        .toMatchObject({
          outcome: 'confirmed',
          result: { outcome: 'not-settled', reason: 'Limit', cause, funds: 'returned' },
        });
      expect(await listLockedBalances(trader)).toEqual([]);
    },
    scenarioTimeoutMs,
  );
});
