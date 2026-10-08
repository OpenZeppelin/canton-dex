import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  liquidityFixture,
  liquidityState,
  settleDeposit,
  settleWithdrawal,
  type LiquidityFixture,
} from "../../tools/actions/liquidity.js";
import {
  requestDeposit,
  requestWithdrawal,
} from "../../tools/actions/requests.js";
import {
  expectDepositAllocated,
  expectProportionalLiquidity,
  expectWithdrawalAllocated,
  expectWithdrawalPaid,
} from "../../tools/assertions/liquidity.js";
import { createContext, type Context } from "../../tools/support/context.js";

describe("Liquidity", () => {
  let ctx: Context;
  let fixture: LiquidityFixture;

  beforeAll(async () => {
    ctx = await createContext();
    fixture = await liquidityFixture(ctx);
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it("returns unused quote tokens from a proportional deposit", async () => {
    const { pool, depositor } = fixture;
    const input = {
      maxBaseAmount: "0.02",
      maxQuoteAmount: "1",
      slippageBps: 0,
    };
    const before = await liquidityState(ctx, pool, depositor);
    const pending = await requestDeposit(depositor, pool.poolId, input);
    await expectDepositAllocated(ctx, pool, depositor, pending, input);
    const deposited = await settleDeposit(ctx, depositor, pending);
    await expectProportionalLiquidity(ctx, pool, depositor, before, deposited, {
      baseIn: "0.02",
      quoteIn: "0.5",
      quoteRefund: "0.5",
      lpOut: "0.1",
    });
  });

  it("burns LP and pays both pool tokens", async () => {
    const { pool, withdrawer } = fixture;
    const input = { lpAmount: "0.1", slippageBps: 0 };
    const before = await liquidityState(ctx, pool, withdrawer);
    const pending = await requestWithdrawal(withdrawer, pool.poolId, input);
    await expectWithdrawalAllocated(
      ctx,
      pool,
      withdrawer,
      pending,
      input.lpAmount,
    );
    const withdrawn = await settleWithdrawal(ctx, withdrawer, pending);
    await expectWithdrawalPaid(ctx, pool, withdrawer, before, withdrawn, {
      lpBurned: "0.1",
      baseOut: "0.02",
      quoteOut: "0.5",
    });
  });

  it("rejects a withdrawal above the trader's LP balance", async () => {
    const { pool, withdrawer } = fixture;
    await expect(
      withdrawer.client.lp.quoteWithdrawal({
        poolId: pool.poolId,
        lpAmount: "0.3",
        slippageBps: 100,
      }),
    ).rejects.toThrow("HTTP 409: Available token balance is too small");
  });
});
