import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  requestSwap,
  setSettlementPolicy,
  waitForSettlement,
  waitForSwap,
} from "../../tools/actions/index.js";
import { settlementFixture } from "../../tools/actions/settlement-fixtures.js";
import {
  expectSwapBatch,
  expectSwapWaitingForBatch,
} from "../../tools/assertions/settlements.js";
import { expectRequestRecorded } from "../../tools/assertions/requests.js";

describe("Automatic settlement", () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  beforeAll(async () => {
    fixture = await settlementFixture({
      names: ["automatic-trader"],
      liquidity: { maxBaseAmount: "0.04", maxQuoteAmount: "0.8" },
    });
  });
  afterAll(() => fixture?.ctx.close());

  it("waits for two swaps before dispatching an automatic batch", async () => {
    const { ctx, pool } = fixture;
    const trader = fixture.traders[0];
    const first = await requestSwap(trader, pool.poolId, {
      amountIn: "0.00001",
    });

    await setSettlementPolicy(ctx, pool.poolId, "swap", {
      automaticEnabled: true,
      batchSize: 2,
    });

    await expectSwapWaitingForBatch(trader, first.swapId, 5_000);
    const second = await requestSwap(trader, pool.poolId, {
      amountIn: "0.00001",
    });
    const firstDone = await waitForSwap(trader, first.swapId, "SETTLED");
    const secondDone = await waitForSwap(trader, second.swapId, "SETTLED");
    expect(secondDone.settlementId).toBe(firstDone.settlementId);
    const batch = await waitForSettlement(ctx, firstDone.settlementId);
    await expectSwapBatch(
      ctx,
      pool.poolId,
      trader,
      batch,
      [firstDone, secondDone],
      "AUTOMATIC",
    );
    await expectRequestRecorded(ctx, trader, firstDone);
    await expectRequestRecorded(ctx, trader, secondDone);
  });

  it("rejects swaps while paused and permits them after resuming", async () => {
    const {
      ctx,
      pool,
      traders: [trader],
    } = fixture;
    const input = {
      poolId: pool.poolId,
      direction: "BaseToQuote" as const,
      amountIn: "0.00001",
      slippageBps: 100,
    };

    try {
      await ctx.operator.client.admin.setPoolPaused(pool.poolId, true);

      await expect(trader.client.swaps.quote(input)).rejects.toThrow(
        "HTTP 409: Pool is paused",
      );
    } finally {
      await ctx.operator.client.admin.setPoolPaused(pool.poolId, false);
    }

    expect(await trader.client.swaps.quote(input)).toMatchObject({
      poolId: pool.poolId,
    });
  });
});
