/**
 * Settlement, and the operator's pause that holds it: the backend settles the requests Canton recorded, in arrival
 * order, and closes those the pool skips or a rejected attempt names, returning their funds. A scenario pauses its pool,
 * so the requests wait while it arranges what the pool meets, then resumes it. A paused pool prepares no new request, so
 * the traders sign before the pause and submit after it. Every scenario seeds a pool of its own, so they run concurrently.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { DepositQuote, PoolSummary, WithdrawalQuote } from '@canton-dex/client';
import {
  ALLOCATION_INTERFACE_ID,
  ALLOCATION_WITHDRAW_CHOICE,
  DEFERRAL_SECONDS,
  EMPTY_EXTRA_ARGS,
  MAX_SETTLEMENT_DEFERRALS,
  unitsToDecimal,
} from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import {
  executeCommandsWithSnapKey,
  expectProblem,
  listLockedBalances,
  loadRequestStatus,
  quoteDeposit,
  quoteWithdrawal,
  registerSnapPoolTrader,
  requireRequestAllocation,
  settlementTimeoutMs,
  signDepositSubmission,
  signWithdrawalSubmission,
  submitSignedDeposit,
  toUnits,
  waitForFundsReturned,
  waitForResult,
  waitUntil,
  type FundedTrader,
  type SubmittedRequest,
} from './stack.js';
import { cancelAllocationAsVenue, seedTestPool } from './venue.js';

/** The backend polls every second, so it would settle an unpaused pool's requests within this window. */
const pausedPollWindowMs = 5_000;
/** Every deferral of a request, then the attempt that skips it and the return of its funds. */
const deferralTimeoutMs = MAX_SETTLEMENT_DEFERRALS * DEFERRAL_SECONDS * 1_000 + 2 * settlementTimeoutMs;
const zeroToleranceBps = 0;
/** The shortest settlement deadline the venue accepts is the signing window: 45 seconds from the quote. */
const shortDeadlineMs = 60_000;
/** Registrations, then the requests a scenario holds, defers or lets expire, and their results. */
const scenarioTimeoutMs = 240_000;

/** Deposits for the trader and returns the LP tokens the deposit minted. */
async function depositWithSnapForLp(trader: FundedTrader, pool: PoolSummary) {
  const request = await submitSignedDeposit(trader, await quoteDeposit(trader, pool, '0.1'));
  return toUnits((await waitForResult(request, 'settled')).lpAmount);
}

const waitForSettledAt = async (request: SubmittedRequest) =>
  Date.parse((await waitForResult(request, 'settled')).settledAt);

/** The quote with a settlement deadline a minute away, which a paused pool lets pass. */
const withShortDeadline = <Q extends DepositQuote | WithdrawalQuote>(quote: Q): Q => ({
  ...quote,
  settlementDeadline: new Date(Date.now() + shortDeadlineMs).toISOString(),
});

/** Expects the requests to stay queued while the backend polls the paused pool. */
async function expectQueued(requests: readonly SubmittedRequest[]) {
  await setTimeout(pausedPollWindowMs);
  expect(await Promise.all(requests.map(loadRequestStatus))).toMatchObject(
    requests.map(() => ({ outcome: 'confirmed', result: { outcome: 'queued' } })),
  );
}

describe.concurrent('Run settlements', () => {
  it(
    'settles the deposits of two traders recorded while the pool was paused in one attempt, each within its limits',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const [first, second] = await Promise.all([
        registerSnapPoolTrader(operator, pool),
        registerSnapPoolTrader(operator, pool),
      ]);
      const [firstQuote, secondQuote] = [
        await quoteDeposit(first, pool, '0.01'),
        await quoteDeposit(second, pool, '0.02'),
      ];
      const submitFirst = await signDepositSubmission(first, firstQuote);
      const submitSecond = await signDepositSubmission(second, secondQuote);
      await operator.client.admin.pausePool(pool.poolId);
      const firstRequest = await submitFirst();
      const secondRequest = await submitSecond();
      await expectQueued([firstRequest, secondRequest]);

      await operator.client.admin.resumePool(pool.poolId);

      const [firstResult, secondResult] = await Promise.all([
        waitForResult(firstRequest, 'settled'),
        waitForResult(secondRequest, 'settled'),
      ]);
      expect(firstResult.settledAt).toBe(secondResult.settledAt);
      // A deposit settled before another in the same attempt may round the later one's shares down, within its minimum.
      const isWithinLimits = ({ lpAmount }: { lpAmount: string }, { minLpOut, expectedLpAmount }: DepositQuote) =>
        toUnits(lpAmount) >= toUnits(minLpOut) && toUnits(lpAmount) <= toUnits(expectedLpAmount);
      expect([isWithinLimits(firstResult, firstQuote), isWithinLimits(secondResult, secondQuote)]).toEqual([
        true,
        true,
      ]);
    },
    scenarioTimeoutMs,
  );

  it(
    'holds what a paused pool records, then settles it in arrival order across kinds once the pool resumes',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const [lpHolder, first, last] = await Promise.all([
        registerSnapPoolTrader(operator, pool),
        registerSnapPoolTrader(operator, pool),
        registerSnapPoolTrader(operator, pool),
      ]);
      const lp = await depositWithSnapForLp(lpHolder, pool);
      const firstQuote = await quoteDeposit(first, pool, '0.01');
      const lpAmount = unitsToDecimal(lp / 2n);
      const submitFirst = await signDepositSubmission(first, firstQuote);
      const submitWithdrawal = await signWithdrawalSubmission(
        lpHolder,
        await quoteWithdrawal(lpHolder, pool, lpAmount),
      );
      const submitLast = await signDepositSubmission(last, await quoteDeposit(last, pool, '0.01'));
      const paused = { poolId: pool.poolId, paused: true };
      await expect(operator.client.admin.pausePool(pool.poolId)).resolves.toEqual(paused);
      await expect(operator.client.admin.pausePool(pool.poolId)).resolves.toEqual(paused);
      await expectProblem(() => operator.client.admin.pausePool(randomUUID()), 404);
      await expectProblem(() => quoteDeposit(first, pool, '0.01'), 409, 'POOL_PAUSED');
      const firstDeposit = await submitFirst();
      const requests = [firstDeposit, await submitWithdrawal(), await submitLast()];

      await expectQueued(requests);
      expect(await first.client.pools.listPools()).toContainEqual(expect.objectContaining(paused));
      const locked = await listLockedBalances(first);
      expect(locked.map(({ instrumentId, locked }) => [instrumentId, toUnits(locked)])).toEqual([
        [pool.baseSymbol, toUnits(firstQuote.baseAmount)],
        [pool.quoteSymbol, toUnits(firstQuote.quoteAmount)],
      ]);
      const [position] = await lpHolder.client.positions.listPositions();
      expect(toUnits(position?.lpLocked)).toBe(toUnits(lpAmount));
      await expect(
        operator.client.depositRequests.listDepositRequests({ search: firstDeposit.requestId }),
      ).resolves.toMatchObject({ items: [{ status: 'confirmed', result: { outcome: 'queued' } }] });

      await expect(operator.client.admin.resumePool(pool.poolId)).resolves.toEqual({ ...paused, paused: false });

      const settledAt = await Promise.all(requests.map(waitForSettledAt));
      // The withdrawal between the deposits splits them into three attempts, settled one after another.
      expect(new Set(settledAt).size).toBe(requests.length);
      expect(settledAt).toEqual(settledAt.toSorted((left, right) => left - right));
      expect(await Promise.all([first, lpHolder, last].map(listLockedBalances))).toEqual([[], [], []]);
    },
    scenarioTimeoutMs,
  );

  it(
    'defers a deposit that the price left outside its limits, then returns its funds once the pool skips it',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const [lpHolder, trader] = await Promise.all([
        registerSnapPoolTrader(operator, pool),
        registerSnapPoolTrader(operator, pool),
      ]);
      const lp = await depositWithSnapForLp(lpHolder, pool);
      // Each payout rounds down on its own token's grid, so the withdrawal moves the pool's price a little.
      const submitWithdrawal = await signWithdrawalSubmission(
        lpHolder,
        await quoteWithdrawal(lpHolder, pool, unitsToDecimal(lp / 3n)),
      );
      // With zero tolerance, the deposit accepts only the price both requests were quoted at.
      const submitDeposit = await signDepositSubmission(
        trader,
        await quoteDeposit(trader, pool, '0.01', zeroToleranceBps),
      );
      await operator.client.admin.pausePool(pool.poolId);
      const withdrawal = await submitWithdrawal();
      const exactDeposit = await submitDeposit();

      await operator.client.admin.resumePool(pool.poolId);

      await waitForSettledAt(withdrawal);
      const { cause, deferrals } = await waitForResult(exactDeposit, 'deferred');
      expect(deferrals).toBe(1);
      expect(['BelowMinLpOut', 'RatioOutOfBand']).toContain(cause);
      await waitForFundsReturned(exactDeposit, { reason: 'Limit', cause }, deferralTimeoutMs);
      expect(await listLockedBalances(trader)).toEqual([]);
    },
    scenarioTimeoutMs,
  );

  it(
    'lets a trader withdraw an allocation only past its deadline, then skips the expired deposit and returns the rest',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const quote = withShortDeadline(await quoteDeposit(trader, pool, '0.01'));
      const submit = await signDepositSubmission(trader, quote);
      await operator.client.admin.pausePool(pool.poolId);
      const request = await submit();
      const allocation = await requireRequestAllocation(request, pool.baseSymbol);
      const withdrawAllocation = () =>
        executeCommandsWithSnapKey(trader, [
          {
            ExerciseCommand: {
              templateId: ALLOCATION_INTERFACE_ID,
              contractId: allocation.contractId,
              choice: ALLOCATION_WITHDRAW_CHOICE,
              choiceArgument: { actors: [trader.partyId], extraArgs: EMPTY_EXTRA_ARGS },
            },
          },
        ]);

      await expect(withdrawAllocation()).rejects.toThrow(/cannot-withdraw-committed-allocation/);
      await setTimeout(Date.parse(quote.settlementDeadline) - Date.now());
      // Ledger time passes the deadline a moment after the clock does.
      await waitUntil(withdrawAllocation);
      expect((await listLockedBalances(trader)).map(({ instrumentId }) => instrumentId)).toEqual([pool.quoteSymbol]);
      await operator.client.admin.resumePool(pool.poolId);

      await waitForFundsReturned(request, { reason: 'Deadline', cause: 'Expired' });
      expect(await listLockedBalances(trader)).toEqual([]);
    },
    scenarioTimeoutMs,
  );

  it(
    'skips a withdrawal a paused pool held past its deadline, and returns its LP',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const lp = await depositWithSnapForLp(trader, pool);
      const quote = withShortDeadline(await quoteWithdrawal(trader, pool, unitsToDecimal(lp / 2n)));
      const submit = await signWithdrawalSubmission(trader, quote);
      await operator.client.admin.pausePool(pool.poolId);
      const request = await submit();

      // Ledger time passes the deadline a moment after the clock does, so the pool resumes a poll window later.
      await setTimeout(Date.parse(quote.settlementDeadline) - Date.now() + pausedPollWindowMs);
      await operator.client.admin.resumePool(pool.poolId);

      await waitForFundsReturned(request, { reason: 'Deadline', cause: 'Expired' });
      const [position] = await trader.client.positions.listPositions();
      expect([toUnits(position?.lpAvailable), toUnits(position?.lpLocked)]).toEqual([lp, 0n]);
    },
    scenarioTimeoutMs,
  );

  it(
    'records the rejection of an attempt whose allocation the venue cancelled, and settles the other request anew',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const [cancelled, kept] = await Promise.all([
        registerSnapPoolTrader(operator, pool),
        registerSnapPoolTrader(operator, pool),
      ]);
      const submitCancelled = await signDepositSubmission(cancelled, await quoteDeposit(cancelled, pool, '0.01'));
      const submitKept = await signDepositSubmission(kept, await quoteDeposit(kept, pool, '0.01'));
      await operator.client.admin.pausePool(pool.poolId);
      const cancelledRequest = await submitCancelled();
      const keptRequest = await submitKept();
      const allocation = await requireRequestAllocation(cancelledRequest, pool.baseSymbol);

      await cancelAllocationAsVenue(allocation.contractId);
      await operator.client.admin.resumePool(pool.poolId);

      await waitForFundsReturned(cancelledRequest, { reason: 'Terms', cause: 'allocation-archived' });
      await waitForSettledAt(keptRequest);
      expect(await Promise.all([cancelled, kept].map(listLockedBalances))).toEqual([[], []]);
    },
    scenarioTimeoutMs,
  );
});
