import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { settlementFixture } from "../../tools/actions/settlement-fixtures.js";
import { requestSwap, runSettlement } from "../../tools/actions/index.js";
import {
  expectSlippageRefund,
  expectSwapInputApplied,
} from "../../tools/assertions/settlements.js";

describe("Rejected requests", () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  beforeAll(async () => {
    fixture = await settlementFixture({
      names: ["first-swap", "slippage-rejection"],
      pool: { initialRatio: "25" },
      liquidity: { maxBaseAmount: "0.04", maxQuoteAmount: "1" },
    });
  });
  afterAll(() => fixture?.ctx.close());

  it("settles the valid swap and returns the input rejected for slippage", async () => {
    const { ctx, pool } = fixture;
    const first = fixture.traders[0];
    const rejected = fixture.traders[1]!;
    const before = await rejected.client.tokens.balances();
    const leading = await requestSwap(first, pool.poolId, {
      amountIn: "0.01",
      slippageBps: 0,
    });
    const pending = await requestSwap(rejected, pool.poolId, {
      amountIn: "0.001",
      slippageBps: 0,
    });

    const monitoring = await fixture.api.monitoring(pool.poolId);
    expect(monitoring.blockedRequest).toEqual({
      type: "swap",
      requestId: pending.swapId,
    });
    expect(monitoring.blockedReason).toContain("minimum output");

    const settlement = await runSettlement(ctx, pool.poolId);

    await expectSwapInputApplied(ctx, first, settlement, leading, {
      baseReserveBefore: "0.04",
    });
    await expectSlippageRefund(ctx, pool, rejected, pending, before);
    expect(await fixture.api.monitoring(pool.poolId)).toMatchObject({
      blockedRequest: null,
      blockedReason: null,
    });
  });
});
