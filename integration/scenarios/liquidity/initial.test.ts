import { afterAll, beforeAll, it } from "vitest";
import {
  initialLiquidityFixture,
  liquidityState,
  settleDeposit,
  type InitialLiquidityFixture,
} from "../../tools/actions/liquidity.js";
import { requestDeposit } from "../../tools/actions/requests.js";
import {
  expectDepositAllocated,
  expectInitialLiquidity,
} from "../../tools/assertions/liquidity.js";
import { createContext, type Context } from "../../tools/support/context.js";

let ctx: Context;
let fixture: InitialLiquidityFixture;

beforeAll(async () => {
  ctx = await createContext();
  fixture = await initialLiquidityFixture(ctx);
});
afterAll(async () => {
  await ctx?.close();
});

it("funds the empty pool and mints LP while keeping the permanent minimum", async () => {
  const { pool, trader } = fixture;
  const input = { maxBaseAmount: "0.04", maxQuoteAmount: "1", slippageBps: 0 };
  const before = await liquidityState(ctx, pool, trader);
  const quote = await trader.client.lp.quoteDeposit({
    poolId: pool.poolId,
    ...input,
  });
  const pending = await requestDeposit(trader, pool.poolId, input);
  await expectDepositAllocated(ctx, pool, trader, pending, input);
  const funded = await settleDeposit(ctx, trader, pending);
  await expectInitialLiquidity(
    ctx,
    pool,
    trader,
    { quote, before, funded },
    {
      baseIn: "0.04",
      quoteIn: "1",
      lpOut: "0.1999999",
      permanentLp: "0.0000001",
    },
  );
});
