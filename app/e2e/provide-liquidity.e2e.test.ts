/**
 * Provide liquidity: a trader deposits into a pool and withdraws from it, with the Snap wallet or a CIP-0103 wallet,
 * and the venue records, settles or expires each request from what reaches the ledger. Every scenario that settles
 * seeds a pool of its own, so they run concurrently and move prices freely.
 */
import { randomUUID } from 'node:crypto';
import { createDexClient, type PoolSummary } from '@canton-dex/client';
import {
  calculateLiquidityRatio,
  calculateRedemption,
  DAML_DECIMAL_PLACES,
  POOL_TEMPLATES,
  unitsToDecimal,
} from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import { fundCip103Trader, linkCip103Trader, submitCip103Deposit, submitCip103Withdrawal } from './cip103-wallet.js';
import {
  addAmounts,
  backendUrl,
  executePreparedSnapTransaction,
  expectProblem,
  listActiveContracts,
  listLockedBalances,
  quoteDeposit,
  quoteWithdrawal,
  registerSnapPoolTrader,
  signDeposit,
  signIn,
  signInAsOperator,
  submitSignedDeposit,
  submitSignedWithdrawal,
  subtractAmounts,
  toUnits,
  waitForResult,
  waitUntil,
  type Session,
  type SubmittedRequest,
} from './stack.js';
import { seedTestPool } from './venue.js';

/** The Snap signing window plus the time the participant takes to report a record time past it. */
const expiryTimeoutMs = 100_000;
/** Registrations, then a deposit and a withdrawal, each settled or expired. */
const scenarioTimeoutMs = 180_000;
const hashLengthBytes = 32;
const maxToleranceBps = 5_000;

/** The pool as the operator lists it now, with its reserves. */
async function requireListedPool(operator: Session, { poolId }: PoolSummary) {
  const pool = (await operator.client.pools.listPools()).find((listed) => listed.poolId === poolId);
  if (!pool?.reserves) throw new Error(`The operator lists no state for the pool ${poolId}`);
  return { ...pool, reserves: pool.reserves };
}

/** The trader's balances by instrument, as amounts available and locked. */
async function loadBalances({ client }: Session) {
  return Object.fromEntries(
    (await client.faucet.listBalances()).map(({ instrumentId, available, locked }) => [
      instrumentId,
      { available, locked },
    ]),
  );
}

const searchRequestsAsOperator = ({ client }: Session, { kind, requestId }: SubmittedRequest) =>
  kind === 'deposit'
    ? client.depositRequests.listDepositRequests({ search: requestId })
    : client.withdrawalRequests.listWithdrawalRequests({ search: requestId });

interface SettledAmounts {
  baseAmount: string;
  quoteAmount: string;
  lpAmount: string;
}

const toAmountUnits = ({ baseAmount, quoteAmount, lpAmount }: Record<keyof SettledAmounts, unknown>) =>
  [baseAmount, quoteAmount, lpAmount].map(toUnits);

/**
 * Waits until the operator lists the request settled, which only the backend's own recording and settlement make so,
 * and expects its result and the trader's ledger receipt to move the amounts given.
 */
async function expectSettled(operator: Session, request: SubmittedRequest, amounts: SettledAmounts) {
  const result = await waitUntil(async () => {
    const [item] = (await searchRequestsAsOperator(operator, request)).items;
    if (item?.status !== 'confirmed' || item.result.outcome !== 'settled')
      throw new Error(`The operator lists ${request.requestId} unsettled`);
    return item.result;
  });
  expect(toAmountUnits(result)).toEqual(toAmountUnits(amounts));
  const receipt = (await listActiveContracts(request.trader, request.trader.partyId)).find(
    ({ templateId, createArgument }) =>
      templateId.endsWith(`:${POOL_TEMPLATES.receipt}`) && createArgument.requestId === request.requestId,
  );
  if (!receipt) throw new Error(`The trader holds no receipt for ${request.requestId}`);
  const outcome = receipt.createArgument.outcome as { tag: string; value: Record<keyof SettledAmounts, unknown> };
  expect(outcome.tag).toBe(request.kind === 'deposit' ? 'LiquidityDeposited' : 'LiquidityWithdrawn');
  expect(toAmountUnits(outcome.value)).toEqual(toAmountUnits(amounts));
}

/** Expects the trader's position in the pool to hold the LP and redeem it at the pool's current reserves. */
async function expectPosition(operator: Session, trader: Session, pool: PoolSummary, lpAvailable: string) {
  const { reserves, baseDecimals, quoteDecimals } = await requireListedPool(operator, pool);
  expect(await trader.client.positions.listPositions()).toContainEqual({
    poolId: pool.poolId,
    lpAvailable,
    lpLocked: '0',
    share: calculateLiquidityRatio(DAML_DECIMAL_PLACES, 'down', lpAvailable, '1', reserves.lpTokenSupply),
    redemption: calculateRedemption(reserves, lpAvailable, { baseDecimals, quoteDecimals }),
  });
}

describe.concurrent('Request to provide and withdraw liquidity', () => {
  it(
    'settles a deposit at its quote: the balances, the position, the ledger receipt and the operator list agree',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const before = await loadBalances(trader);
      const quote = await quoteDeposit(trader, pool, '0.01');
      const { baseAmount, quoteAmount, expectedLpAmount: lpAmount } = quote;

      const request = await submitSignedDeposit(trader, quote);

      await expectSettled(operator, request, { baseAmount, quoteAmount, lpAmount });
      expect(await loadBalances(trader)).toEqual({
        [pool.baseSymbol]: {
          available: subtractAmounts(before[pool.baseSymbol]?.available ?? '0', baseAmount),
          locked: '0',
        },
        [pool.quoteSymbol]: {
          available: subtractAmounts(before[pool.quoteSymbol]?.available ?? '0', quoteAmount),
          locked: '0',
        },
        [pool.lpSymbol]: { available: lpAmount, locked: '0' },
      });
      await expectPosition(operator, trader, pool, lpAmount);
    },
    scenarioTimeoutMs,
  );

  it(
    'settles a withdrawal at its quote: the payouts arrive, the LP supply drops by the burned LP and the position shrinks',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const deposit = await quoteDeposit(trader, pool, '0.01');
      await waitForResult(await submitSignedDeposit(trader, deposit), 'settled');
      const before = await loadBalances(trader);
      const supplyBefore = (await requireListedPool(operator, pool)).reserves.lpTokenSupply;
      const lpAmount = unitsToDecimal(toUnits(deposit.expectedLpAmount) / 2n);
      const quote = await quoteWithdrawal(trader, pool, lpAmount);

      const request = await submitSignedWithdrawal(trader, quote);

      await expectSettled(operator, request, {
        baseAmount: quote.baseAmount,
        quoteAmount: quote.quoteAmount,
        lpAmount,
      });
      const supplyAfter = (await requireListedPool(operator, pool)).reserves.lpTokenSupply;
      expect(toUnits(supplyAfter)).toBe(toUnits(supplyBefore) - toUnits(lpAmount));
      const lpLeft = subtractAmounts(deposit.expectedLpAmount, lpAmount);
      expect(await loadBalances(trader)).toEqual({
        [pool.baseSymbol]: {
          available: addAmounts(before[pool.baseSymbol]?.available ?? '0', quote.baseAmount),
          locked: '0',
        },
        [pool.quoteSymbol]: {
          available: addAmounts(before[pool.quoteSymbol]?.available ?? '0', quote.quoteAmount),
          locked: '0',
        },
        [pool.lpSymbol]: { available: lpLeft, locked: '0' },
      });
      await expectPosition(operator, trader, pool, lpLeft);
    },
    scenarioTimeoutMs,
  );

  it(
    'records and settles at their quotes the deposit and the withdrawal a CIP-0103 wallet submits by itself',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await linkCip103Trader(operator, pool.poolId);
      await fundCip103Trader(trader, pool);
      const deposit = await quoteDeposit(trader, pool, '0.01');

      const depositRequest = await submitCip103Deposit(trader, deposit);
      await expectSettled(operator, depositRequest, {
        baseAmount: deposit.baseAmount,
        quoteAmount: deposit.quoteAmount,
        lpAmount: deposit.expectedLpAmount,
      });
      await expectProblem(
        () => trader.client.depositRequests.submitDeposit(depositRequest.requestId, { signature: 'unused' }),
        403,
      );
      const withdrawal = await quoteWithdrawal(trader, pool, deposit.expectedLpAmount);
      await expectSettled(operator, await submitCip103Withdrawal(trader, withdrawal), {
        baseAmount: withdrawal.baseAmount,
        quoteAmount: withdrawal.quoteAmount,
        lpAmount: deposit.expectedLpAmount,
      });

      expect(await trader.client.positions.listPositions()).toEqual([]);
      expect(await listLockedBalances(trader)).toEqual([]);
    },
    scenarioTimeoutMs,
  );

  it('prepares a withdrawal of Bob’s seeded position for his CIP-0103 wallet, which alone locks the LP', async () => {
    const operator = await signInAsOperator();
    const bob = await signIn('bob', 'bob');
    const [position] = await bob.client.positions.listPositions();
    if (!position) throw new Error('The demo seeded no position for bob');
    const { withdrawalRequests } = bob.client;
    const input = { poolId: position.poolId, lpAmount: position.lpAvailable, toleranceBps: 50 };
    await expectProblem(() => operator.client.withdrawalRequests.quoteWithdrawal(input), 403);
    await expectProblem(
      () => withdrawalRequests.quoteWithdrawal({ ...input, toleranceBps: maxToleranceBps + 1 }),
      400,
      'INVALID_REQUEST',
    );

    const quote = await withdrawalRequests.quoteWithdrawal(input);
    const requestId = randomUUID();
    const [prepared, retried] = await Promise.all([
      withdrawalRequests.prepareWithdrawal(requestId, quote),
      withdrawalRequests.prepareWithdrawal(requestId, quote),
    ]);

    expect(prepared).toMatchObject({ outcome: 'prepared', wallet: 'cip103', requestId, quote });
    expect(retried).toEqual(prepared);
    await expect(
      operator.client.withdrawalRequests.listWithdrawalRequests({ search: requestId }),
    ).resolves.toMatchObject({ items: [{ ...input, requestId, status: 'pending' }], nextCursor: null });
    expect(await bob.client.positions.listPositions()).toContainEqual(position);
  });

  it(
    'recovers a deposit whose submit response was lost, and answers a repeated prepare or submit with the recorded request',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const requestId = randomUUID();
      const quote = await quoteDeposit(trader, pool, '0.01');
      const { prepared, signature } = await signDeposit(trader, requestId, quote);
      expect(await trader.client.depositRequests.prepareDeposit(requestId, quote)).toEqual(prepared);
      const { depositRequests: interrupted } = createDexClient({
        baseUrl: backendUrl,
        loadAccessToken: () => trader.accessToken,
        fetchImpl: async (url, options) => {
          const response = await fetch(url, options);
          if (!response.ok) return response;
          await response.body?.cancel();
          throw new Error('Connection closed before the client received the response');
        },
      });

      await expect(interrupted.submitDeposit(requestId, { signature })).rejects.toMatchObject({ kind: 'network' });

      await waitForResult({ trader, kind: 'deposit', requestId }, 'settled');
      const recorded = { outcome: 'confirmed', requestId, result: { outcome: 'settled' } };
      await expect(trader.client.depositRequests.prepareDeposit(requestId, quote)).resolves.toMatchObject(recorded);
      await expect(trader.client.depositRequests.submitDeposit(requestId, { signature })).resolves.toMatchObject(
        recorded,
      );
      await expectProblem(() => trader.client.depositRequests.reconcileDeposit(randomUUID()), 404);
    },
    scenarioTimeoutMs,
  );

  it(
    'records a deposit the Snap wallet executed on Canton by itself, without asking the DEX to submit it',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const requestId = randomUUID();
      const quote = await quoteDeposit(trader, pool, '0.01');
      const { prepared, signature } = await signDeposit(trader, requestId, quote);

      await executePreparedSnapTransaction(trader, prepared.snap.preparedTransaction, signature);

      await expectSettled(
        operator,
        { trader, kind: 'deposit', requestId },
        { baseAmount: quote.baseAmount, quoteAmount: quote.quoteAmount, lpAmount: quote.expectedLpAmount },
      );
    },
    scenarioTimeoutMs,
  );

  it(
    'refuses a wrong signature, a reused request ID, a pool without access and an altered or outdated quote',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const { depositRequests, withdrawalRequests } = trader.client;
      const requestId = randomUUID();
      await expectProblem(() => quoteDeposit(trader, pool, '0.000001'), 400, 'INVALID_REQUEST');
      const quote = await quoteDeposit(trader, pool, '0.01');
      const { signature } = await signDeposit(trader, requestId, quote);
      const otherHashSignature = trader.wallet.sign(Buffer.alloc(hashLengthBytes).toString('base64'));

      await expectProblem(
        () => depositRequests.submitDeposit(requestId, { signature: otherHashSignature }),
        400,
        'INVALID_PREPARATION_SIGNATURE',
      );
      await expect(depositRequests.submitDeposit(requestId, { signature })).resolves.toMatchObject({
        outcome: 'confirmed',
      });
      const settled = await waitForResult({ trader, kind: 'deposit', requestId }, 'settled');
      await expectProblem(
        () => depositRequests.prepareDeposit(requestId, { ...quote, minLpOut: settled.lpAmount }),
        409,
        'REQUEST_ID_IN_USE',
      );
      const otherPool = (await operator.client.pools.listPools()).find(({ poolId }) => poolId !== pool.poolId);
      if (!otherPool) throw new Error('The venue lists no other pool');
      await expectProblem(() => quoteDeposit(trader, otherPool, '0.01'), 403);
      await expectProblem(() => depositRequests.prepareDeposit(randomUUID(), quote), 409, 'DEPOSIT_QUOTE_CHANGED');
      const fresh = await quoteDeposit(trader, pool, '0.005');
      await expectProblem(
        () => depositRequests.prepareDeposit(randomUUID(), { ...fresh, minLpOut: '0.0000000001' }),
        409,
        'DEPOSIT_QUOTE_CHANGED',
      );
      const staleWithdrawal = await quoteWithdrawal(trader, pool, unitsToDecimal(toUnits(settled.lpAmount) / 2n));
      await waitForResult(await submitSignedDeposit(trader, fresh), 'settled');
      await expectProblem(
        () => withdrawalRequests.prepareWithdrawal(randomUUID(), staleWithdrawal),
        409,
        'WITHDRAWAL_QUOTE_CHANGED',
      );
    },
    scenarioTimeoutMs,
  );

  it(
    'expires a deposit and a withdrawal the trader never signs, keeps their funds free and answers a later prepare',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const deposit = await quoteDeposit(trader, pool, '0.01');
      await waitForResult(await submitSignedDeposit(trader, deposit), 'settled');
      const [depositId, withdrawalId] = [randomUUID(), randomUUID()];
      const unsigned = await quoteDeposit(trader, pool, '0.01');

      await trader.client.depositRequests.prepareDeposit(depositId, unsigned);
      await trader.client.withdrawalRequests.prepareWithdrawal(
        withdrawalId,
        await quoteWithdrawal(trader, pool, deposit.expectedLpAmount),
      );

      const toExpiredStatus = (requestId: string) => ({ outcome: 'expired', requestId });
      await waitUntil(async () => {
        expect(
          await Promise.all([
            trader.client.depositRequests.reconcileDeposit(depositId),
            trader.client.withdrawalRequests.reconcileWithdrawal(withdrawalId),
          ]),
        ).toEqual([toExpiredStatus(depositId), toExpiredStatus(withdrawalId)]);
      }, expiryTimeoutMs);
      await expect(trader.client.depositRequests.prepareDeposit(depositId, unsigned)).resolves.toEqual(
        toExpiredStatus(depositId),
      );
      expect(await listLockedBalances(trader)).toEqual([]);
    },
    scenarioTimeoutMs,
  );

  it(
    'records only the first of two deposits signed over the same holdings and expires the other',
    async (context) => {
      const { operator, pool } = await seedTestPool(context);
      const trader = await registerSnapPoolTrader(operator, pool);
      const [firstQuote, secondQuote] = await Promise.all([
        quoteDeposit(trader, pool, '0.01'),
        quoteDeposit(trader, pool, '0.01'),
      ]);
      const [firstId, secondId] = [randomUUID(), randomUUID()];
      const [first, second] = await Promise.all([
        signDeposit(trader, firstId, firstQuote),
        signDeposit(trader, secondId, secondQuote),
      ]);
      const { depositRequests } = trader.client;

      await expect(depositRequests.submitDeposit(firstId, { signature: first.signature })).resolves.toMatchObject({
        outcome: 'confirmed',
      });
      // Canton refuses the spent holdings without INVALID_ARGUMENT, so the DEX keeps the request pending until it expires.
      await expect(depositRequests.submitDeposit(secondId, { signature: second.signature })).resolves.toEqual({
        outcome: 'pending',
        requestId: secondId,
      });

      await waitForResult({ trader, kind: 'deposit', requestId: firstId }, 'settled');
      await waitUntil(async () => {
        expect(await depositRequests.reconcileDeposit(secondId)).toEqual({ outcome: 'expired', requestId: secondId });
      }, expiryTimeoutMs);
    },
    scenarioTimeoutMs,
  );
});
