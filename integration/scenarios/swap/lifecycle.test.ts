import type { PoolDetail } from "@canton-dex/client";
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

beforeAll(async () => {
  ctx = await createContext();
  ({ pool, provider } = await liquidSwapPool(ctx));
  recovery = await expiringSwap(ctx, pool.poolId);
});
afterAll(async () => ctx?.close());

describe("Swaps", () => {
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
    await expectSwapFundsLocked(swap.trader, pending, swap.before);
    const settled = await settleSwap(ctx, swap.trader, pending);

    await expectSwapSettlement(ctx, swap, pending, settled);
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

  it("refunds an expired swap and releases its permissions", async () => {
    const { trader, before, pending } = recovery;
    await waitForSwapExpiry(trader, pending);

    const withdrawn = await cancelSwap(trader, pending.swapId);

    await expectSwapRecovered(ctx, trader, withdrawn, before);
    await expectRecoveryRecorded(ctx, pending.swapId);
  });
});
