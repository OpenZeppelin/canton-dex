import type { PoolDetail, Swap } from "@canton-dex/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelSwap } from "../../tools/actions/requests.js";
import {
  expiringSwap,
  liquidSwapPool,
  preparedSwap,
  settleSwap,
  submitPreparedSwap,
  submitWithInvalidSignature,
  waitForSwapExpiry,
  type ExpiringSwap,
} from "../../tools/actions/swaps.js";
import { fundedTrader, type Trader } from "../../tools/actions/traders.js";
import { expectRecoveryRecorded } from "../../tools/assertions/recovery.js";
import {
  expectInvalidSwapSignature,
  expectSwapFundsLocked,
  expectSwapPrice,
  expectSwapRecovered,
  expectSwapReplay,
  expectSwapSettlement,
} from "../../tools/assertions/swaps.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { createPool } from "../../tools/actions/pools.js";

let ctx: Context;
let pool: PoolDetail;
let provider: Trader;
let recovery: ExpiringSwap;

async function expectChronologicalTimes(request: Swap): Promise<void> {
  expect(Date.parse(request.updatedAt)).toBeGreaterThanOrEqual(
    Date.parse(request.createdAt),
  );
  const row = await ctx.database.one<{ chronological: boolean }>(
    "SELECT updated_at >= created_at AS chronological FROM requests WHERE id=$1",
    [request.swapId],
  );
  expect(row.chronological).toBe(true);
}

beforeAll(async () => {
  ctx = await createContext();
  ({ pool, provider } = await liquidSwapPool(ctx));
  recovery = await expiringSwap(ctx, pool.poolId);
});
afterAll(async () => ctx?.close());

describe("Swaps", () => {
  // Run before settlement/monitoring touches the pool so expiry must be visible on a trader read.
  it("refunds an expired swap and releases its permissions", async () => {
    const { trader, before, pending } = recovery;
    await expectChronologicalTimes(pending);
    const expired = await waitForSwapExpiry(trader, pending);

    expect(expired.status).toBe("EXPIRED");
    const stored = await ctx.database.one<{ status: string }>(
      "SELECT status FROM requests WHERE id=$1",
      [pending.swapId],
    );
    expect(stored.status).toBe("READY");
    const expiredActivity = await trader.client.activity({
      status: "EXPIRED",
      unfinished: true,
    });
    expect(expiredActivity.items).toEqual([
      expect.objectContaining({
        type: "swap",
        request: expect.objectContaining({
          swapId: pending.swapId,
          status: "EXPIRED",
          canWithdraw: true,
        }),
      }),
    ]);
    expect(
      (await trader.client.swaps.activity({ status: "READY" })).items,
    ).toEqual([]);

    const withdrawn = await cancelSwap(trader, pending.swapId);

    await expectSwapRecovered(ctx, trader, withdrawn, before);
    await expectRecoveryRecorded(ctx, pending.swapId);
    await expectChronologicalTimes(withdrawn);
    await expect(
      trader.client.swaps.prepareCancellation(pending.swapId),
    ).rejects.toMatchObject({
      kind: "http",
      status: 409,
      problem: { code: "WITHDRAWAL_UNAVAILABLE" },
    });
  });

  it("swaps BTC for ETH at the quoted price", async () => {
    const trader = await fundedTrader(ctx, { poolIds: [pool.poolId] });
    const swap = await preparedSwap(trader, pool.poolId, {
      direction: "BaseToQuote",
      amountIn: "0.001",
    });
    expect(swap.quote.direction).toBe("BaseToQuote");
    await expectSwapPrice(ctx, swap.quote, pool, {
      feeBps: 30,
      outputDecimals: 10,
    });

    const pending = await submitPreparedSwap(swap);
    await expectChronologicalTimes(pending);
    await expectSwapFundsLocked(swap.trader, pending, swap.before);
    const settled = await settleSwap(ctx, swap.trader, pending);

    await expectSwapSettlement(ctx, swap, pending, settled);
    await expectChronologicalTimes(settled.settled);
  });

  it("swaps ETH for BTC at the quoted price", async () => {
    const trader = await fundedTrader(ctx, { poolIds: [pool.poolId] });
    const swap = await preparedSwap(trader, pool.poolId, {
      direction: "QuoteToBase",
      amountIn: "0.02",
    });
    expect(swap.quote.direction).toBe("QuoteToBase");
    await expectSwapPrice(ctx, swap.quote, pool, {
      feeBps: 30,
      outputDecimals: 8,
    });

    const pending = await submitPreparedSwap(swap);
    await expectSwapFundsLocked(swap.trader, pending, swap.before);
    const settled = await settleSwap(ctx, swap.trader, pending);

    await expectSwapSettlement(ctx, swap, pending, settled);
  });

  it("rejects a swap when the trader has insufficient funds", async () => {
    const trader = provider;

    await expect(
      trader.client.swaps.quote({
        poolId: pool.poolId,
        direction: "BaseToQuote",
        amountIn: "1",
        slippageBps: 100,
      }),
    ).rejects.toThrow("HTTP 409: Available token balance is too small");
  });

  it("requires access to the pool before quoting a swap", async () => {
    const otherPool = await createPool(ctx, { quoteSymbol: "USDC" });
    const trader = await fundedTrader(ctx, { poolIds: [otherPool.poolId] });

    await expect(
      trader.client.swaps.quote({
        poolId: pool.poolId,
        direction: "BaseToQuote",
        amountIn: "0.001",
        slippageBps: 100,
      }),
    ).rejects.toThrow(
      "HTTP 409: Current KYC and access to this pool are required",
    );
  });

  it("rejects an invalid signature without locking funds", async () => {
    const swap = await preparedSwap(provider, pool.poolId);

    await expect(submitWithInvalidSignature(swap)).rejects.toThrow(
      "HTTP 400: Invalid transaction signature",
    );

    await expectInvalidSwapSignature(ctx, swap);
  });

  it("accepts the same signed swap only once", async () => {
    const trader = await fundedTrader(ctx, { poolIds: [pool.poolId] });
    const swap = await preparedSwap(trader, pool.poolId);
    const pending = await submitPreparedSwap(swap);

    const repeated = await swap.trader.client.swaps.submit(swap.submission);

    await expectSwapReplay(ctx, swap, pending, repeated);
  });
});
