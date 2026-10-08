import type { PoolDetail, Swap } from "@canton-dex/client";
import type { Context } from "../support/context.js";
import {
  eventually,
  RECOVERY_DEADLINE_SECONDS,
  secondsFromNow,
} from "../support/eventually.js";
import { createPool } from "./pools.js";
import { wrongWalletSignature } from "../support/signing.js";
import {
  prepareSwapSubmission,
  provideLiquidity,
  requestSwap,
  type SwapOptions,
} from "./requests.js";
import { settleRequests } from "./settlements.js";
import { fundedTrader, type Trader } from "./traders.js";
import { waitForSwap } from "./wait.js";

export async function liquidSwapPool(ctx: Context): Promise<PoolDetail> {
  const pool = await createPool(ctx);
  const provider = await fundedTrader(ctx, {
    name: "swap-pool-provider",
    poolIds: [pool.poolId],
  });
  await provideLiquidity(ctx, provider, pool.poolId, {
    maxBaseAmount: "0.05",
    maxQuoteAmount: "1",
  });
  return ctx.operator.client.pools.get(pool.poolId);
}

export async function preparedSwap(
  ctx: Context,
  poolId: string,
  options: SwapOptions = {},
) {
  const trader = await fundedTrader(ctx, { poolIds: [poolId] });
  const before = await trader.client.tokens.balances();
  return {
    trader,
    before,
    ...(await prepareSwapSubmission(trader, poolId, options)),
  };
}

export type PreparedSwap = Awaited<ReturnType<typeof preparedSwap>>;

export async function submitPreparedSwap(swap: PreparedSwap): Promise<Swap> {
  await swap.trader.client.swaps.submit(swap.submission);
  return waitForSwap(swap.trader, swap.prepared.swapId, "READY");
}

export function submitWithInvalidSignature(swap: PreparedSwap) {
  return swap.trader.client.swaps.submit(wrongWalletSignature(swap.prepared));
}

export async function settleSwap(ctx: Context, trader: Trader, pending: Swap) {
  const settlement = await settleRequests(ctx, pending.poolId, {
    request: { type: "swap", requestId: pending.swapId },
  });
  const settled = await waitForSwap(trader, pending.swapId, "SETTLED");
  return { settlement, settled };
}

export type SettledSwap = Awaited<ReturnType<typeof settleSwap>>;

export async function traderWithoutPoolAccess(ctx: Context, poolId: string) {
  const otherPool = (await ctx.operator.client.pools.list()).find(
    (candidate) => candidate.poolId !== poolId,
  );
  if (!otherPool) throw new Error("Bootstrap did not provide a second pool");
  return fundedTrader(ctx, { poolIds: [otherPool.poolId] });
}

export async function expiringSwap(ctx: Context, poolId: string) {
  const trader = await fundedTrader(ctx, { poolIds: [poolId] });
  const before = await trader.client.tokens.balances();
  const pending = await requestSwap(trader, poolId, {
    amountIn: "0.001",
    settlementDeadline: secondsFromNow(RECOVERY_DEADLINE_SECONDS),
  });
  return { trader, before, pending };
}

export type ExpiringSwap = Awaited<ReturnType<typeof expiringSwap>>;

export async function waitForSwapExpiry(trader: Trader, pending: Swap) {
  return eventually(
    () => trader.client.swaps.get(pending.swapId),
    (swap) => swap.canWithdraw,
    { label: "swap expiry", timeoutMs: 90_000, pollMs: 1_000 },
  );
}
