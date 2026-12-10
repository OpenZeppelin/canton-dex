/**
 * Liquidity requests that go wrong before Canton records them, and requests that settle together.
 *
 * A request fails at settlement only through a skip, an ended grant or an archived allocation, and the backend then
 * returns its funds. None of these can be driven from here: the backend settles a request within a second of
 * recording it, so nothing can change on ledger in between, and deposits and withdrawals keep the pool's price, so
 * their signed limits always hold. Expired at settlement needs the same pause. The unit tests of the settlement engine,
 * the settlement ledger and the fund return cover these cases.
 *
 * Every deposit here is a base amount at the demo pool's exact price, which keeps the price the deposit and onboarding
 * scenarios read. A settled withdrawal rounds its payouts down and moves that price, so none settles here.
 */
import { randomUUID } from 'node:crypto';
import type { PoolSummary } from '@canton-dex/client';
import { decimalToUnits, unitsToDecimal, type DepositQuote } from '@canton-dex/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  expectProblem,
  loadSeededVenue,
  registerFundedTrader,
  signDeposit,
  type FundedTrader,
  type Session,
} from './stack.js';

const settlementTimeoutMs = 30_000;
/** The Snap signing window plus the time the participant takes to report a record time past it. */
const expiryTimeoutMs = 100_000;

let operator: Session;
let pool: PoolSummary;

beforeAll(async () => {
  ({ operator, pool } = await loadSeededVenue());
});

const registerTrader = () =>
  registerFundedTrader(operator, pool.poolId, [
    { instrumentId: pool.baseSymbol, amount: '0.1' },
    { instrumentId: pool.quoteSymbol, amount: '20000' },
  ]);

const quoteDeposit = ({ client }: FundedTrader, amount: string) =>
  client.depositRequests.quoteDeposit({ poolId: pool.poolId, amount, side: 'base', slippageBps: 50 });

const quoteWithdrawal = ({ client }: FundedTrader, lpAmount: string) =>
  client.withdrawalRequests.quoteWithdrawal({ poolId: pool.poolId, lpAmount, toleranceBps: 50 });

async function deposit(trader: FundedTrader, quote: DepositQuote) {
  const requestId = randomUUID();
  const { signature } = await signDeposit(trader, requestId, quote);
  await expect(trader.client.depositRequests.submitDeposit(requestId, { signature })).resolves.toMatchObject({
    outcome: 'confirmed',
    requestId,
  });
  return requestId;
}

/** The trader's LP balance once nothing of theirs is locked, that is once every request they submitted settled. */
async function loadSettledLp({ client }: FundedTrader) {
  let lp = 0n;
  await expect
    .poll(
      async () => {
        const balances = await client.faucet.listBalances();
        lp = decimalToUnits(balances.find(({ instrumentId }) => instrumentId === pool.lpSymbol)?.available ?? '0');
        return balances.filter(({ locked }) => decimalToUnits(locked) > 0n).map(({ instrumentId }) => instrumentId);
      },
      { timeout: settlementTimeoutMs },
    )
    .toEqual([]);
  return lp;
}

/** Expects the LP a deposit minted to lie between its signed minimum and its quote, which a deposit settled before it in the same attempt may round down. */
function expectMintedLp(lp: bigint, { minLpOut, expectedLpAmount }: DepositQuote) {
  expect(lp >= decimalToUnits(minLpOut) && lp <= decimalToUnits(expectedLpAmount)).toBe(true);
}

describe('liquidity requests', () => {
  it('settles the deposits of two traders recorded together and reports what each minted', async () => {
    const [first, second] = await Promise.all([registerTrader(), registerTrader()]);
    const [firstQuote, secondQuote] = await Promise.all([quoteDeposit(first, '0.01'), quoteDeposit(second, '0.02')]);

    const requestIds = await Promise.all([deposit(first, firstQuote), deposit(second, secondQuote)]);
    const [firstLp, secondLp] = [await loadSettledLp(first), await loadSettledLp(second)];
    expectMintedLp(firstLp, firstQuote);
    expectMintedLp(secondLp, secondQuote);
    const results = [firstLp, secondLp].map((lp) => ({ outcome: 'settled', lpAmount: unitsToDecimal(lp) }));
    await expect
      .poll(
        () =>
          Promise.all(
            requestIds.map(
              async (search) => (await operator.client.depositRequests.listDepositRequests({ search })).items,
            ),
          ),
        { timeout: settlementTimeoutMs },
      )
      .toMatchObject(
        requestIds.map((requestId, index) => [{ requestId, status: 'confirmed', result: results[index] }]),
      );
    const positions = await first.client.positions.listPositions();
    expect(positions).toContainEqual(expect.objectContaining({ poolId: pool.poolId }));
  });

  it('asks for a new quote once a settled request changed the pool or the quote was altered', async () => {
    const trader = await registerTrader();
    const firstQuote = await quoteDeposit(trader, '0.01');
    await deposit(trader, firstQuote);
    const firstLp = await loadSettledLp(trader);
    expect(firstLp).toBe(decimalToUnits(firstQuote.expectedLpAmount));

    const staleDeposit = await quoteDeposit(trader, '0.005');
    const staleWithdrawal = await quoteWithdrawal(trader, unitsToDecimal(firstLp / 2n));
    const nextQuote = await quoteDeposit(trader, '0.005');
    await deposit(trader, nextQuote);
    expect(await loadSettledLp(trader)).toBe(firstLp + decimalToUnits(nextQuote.expectedLpAmount));

    const { depositRequests, withdrawalRequests } = trader.client;
    await expectProblem(() => depositRequests.prepareDeposit(randomUUID(), staleDeposit), 409, 'DEPOSIT_QUOTE_CHANGED');
    await expectProblem(
      () => withdrawalRequests.prepareWithdrawal(randomUUID(), staleWithdrawal),
      409,
      'WITHDRAWAL_QUOTE_CHANGED',
    );
    const fresh = await quoteDeposit(trader, '0.005');
    await expectProblem(
      () => depositRequests.prepareDeposit(randomUUID(), { ...fresh, minLpOut: '0.0000000001' }),
      409,
      'DEPOSIT_QUOTE_CHANGED',
    );
  });

  it('expires a deposit the trader never signs and keeps its funds free', async () => {
    const trader = await registerTrader();
    const requestId = randomUUID();
    const quote = await quoteDeposit(trader, '0.01');
    const prepared = await trader.client.depositRequests.prepareDeposit(requestId, quote);
    expect(prepared).toMatchObject({ outcome: 'prepared', requestId });

    await expect
      .poll(() => trader.client.depositRequests.reconcileDeposit(requestId), {
        timeout: expiryTimeoutMs,
        interval: 5_000,
      })
      .toEqual({ outcome: 'expired', requestId });
    await expect(trader.client.depositRequests.prepareDeposit(requestId, quote)).resolves.toEqual({
      outcome: 'expired',
      requestId,
    });
    const balances = await trader.client.faucet.listBalances();
    expect(balances.filter(({ locked }) => decimalToUnits(locked) > 0n)).toEqual([]);
  });

  it('records only the first of two deposits signed over the same holdings and expires the other', async () => {
    const trader = await registerTrader();
    const [firstQuote, secondQuote] = await Promise.all([quoteDeposit(trader, '0.01'), quoteDeposit(trader, '0.01')]);
    const [firstId, secondId] = [randomUUID(), randomUUID()];
    const [{ signature: firstSignature }, { signature: secondSignature }] = await Promise.all([
      signDeposit(trader, firstId, firstQuote),
      signDeposit(trader, secondId, secondQuote),
    ]);
    const { depositRequests } = trader.client;

    await expect(depositRequests.submitDeposit(firstId, { signature: firstSignature })).resolves.toMatchObject({
      outcome: 'confirmed',
      requestId: firstId,
    });
    // Canton refuses the spent holdings without INVALID_ARGUMENT, so the DEX keeps the request pending until it expires.
    await expect(depositRequests.submitDeposit(secondId, { signature: secondSignature })).resolves.toEqual({
      outcome: 'pending',
      requestId: secondId,
    });
    expect(await loadSettledLp(trader)).toBe(decimalToUnits(firstQuote.expectedLpAmount));
    await expect
      .poll(() => depositRequests.reconcileDeposit(secondId), { timeout: expiryTimeoutMs, interval: 5_000 })
      .toEqual({ outcome: 'expired', requestId: secondId });
  });
});
