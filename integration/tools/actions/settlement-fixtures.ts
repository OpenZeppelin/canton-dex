import { createContext } from "../support/context.js";
import { completeTogether } from "../support/parallel.js";
import { createPool, type CreatePoolOptions } from "./pools.js";
import {
  provideLiquidity,
  requestSwap,
  requestDeposit,
  type DepositOptions,
} from "./requests.js";
import { secondsFromNow } from "../support/eventually.js";
import { settleRequests } from "./settlements.js";
import { waitForSwap } from "./wait.js";
import { fundedTrader, type Trader } from "./traders.js";

interface SettlementFixtureOptions {
  names: readonly string[];
  pool?: CreatePoolOptions;
  liquidity: DepositOptions;
}

/** Fund external traders; the first trader provides the pool's initial liquidity. */
export async function settlementFixture(options: SettlementFixtureOptions) {
  if (options.names.length === 0)
    throw new Error("A settlement fixture needs a trader");
  const ctx = await createContext();
  try {
    const pool = await createPool(ctx, options.pool);
    const traders = (await completeTogether(
      options.names.map((name) =>
        fundedTrader(ctx, { name, poolIds: [pool.poolId] }),
      ),
    )) as [Trader, ...Trader[]];
    const liquidity = await provideLiquidity(
      ctx,
      traders[0],
      pool.poolId,
      options.liquidity,
    );
    return {
      ctx,
      pool,
      traders,
      liquidity,
      api: ctx.operator.client.admin.settlements,
    };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

/** Submit each signed request in order; traders cannot spend the same holding concurrently. */
export async function queueSwaps(
  trader: Trader,
  poolId: string,
  count: number,
) {
  const requests = [];
  for (let index = 0; index < count; index++) {
    requests.push(await requestSwap(trader, poolId, { amountIn: "0.00001" }));
  }
  return requests;
}

/** The first deposit consents to the old price; the second sees a real settled swap. */
export async function depositsAroundPriceMove(
  fixture: Awaited<ReturnType<typeof settlementFixture>>,
) {
  const {
    ctx,
    pool,
    traders: [provider],
  } = fixture;
  const trader = fixture.traders[1]!;
  const amounts = { maxBaseAmount: "0.005", maxQuoteAmount: "0.125" };
  const first = await requestDeposit(trader, pool.poolId, {
    ...amounts,
    slippageBps: 0,
    settlementDeadline: secondsFromNow(300),
  });
  const swap = await requestSwap(provider, pool.poolId, {
    amountIn: "0.01",
    settlementDeadline: secondsFromNow(300),
  });
  await settleRequests(ctx, pool.poolId, {
    request: { type: "swap", requestId: swap.swapId },
  });
  const settledSwap = await waitForSwap(provider, swap.swapId, "SETTLED");
  const second = await requestDeposit(trader, pool.poolId, {
    ...amounts,
    settlementDeadline: secondsFromNow(300),
  });
  const beforeReserves = (
    await ctx.operator.client.admin.settlements.monitoring(pool.poolId)
  ).pool.reserves;
  return { first, second, settledSwap, beforeReserves };
}
