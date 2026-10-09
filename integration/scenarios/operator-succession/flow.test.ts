import type { PoolDetail } from "@canton-dex/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activateSuccessor } from "../../tools/actions/governance.js";
import {
  createPool,
  fundedTrader,
  provideLiquidity,
  requestDeposit,
  requestSwap,
  requestWithdrawal,
  settleRequests,
  waitForSwap,
  type Trader,
} from "../../tools/actions/index.js";
import {
  expectOperatorChangeCompleted,
  expectOperatorChangeProposed,
  expectOperatorInvitationClosed,
  expectOperatorProposalUnchanged,
  expectSuccessorAccess,
  expectSuccessorOperatingPool,
  expectSuccessionFundsLocked,
  expectSuccessionPoolBacking,
  expectSuccessionRequestsCancelled,
  expectTransferredPool,
  poolAuthority,
  captureSuccessionState,
} from "../../tools/assertions/governance.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { secondsFromNow } from "../../tools/support/eventually.js";

describe("Operator succession", () => {
  let ctx: Context;
  let btcPool: PoolDetail;
  let ethPool: PoolDetail;
  let secondPoolTrader: Trader;

  beforeAll(async () => {
    // The runner provisions the successor identity before starting this file's backend.
    ctx = await createContext();
    btcPool = await createPool(ctx, {
      baseSymbol: "BTC",
      quoteSymbol: "USDC",
      initialRatio: "60000",
    });
    ethPool = await createPool(ctx, {
      baseSymbol: "ETH",
      quoteSymbol: "USDC",
      initialRatio: "3000",
    });
    secondPoolTrader = await fundedTrader(ctx, {
      name: "second-pool-trader",
      poolIds: [btcPool.poolId],
    });
    // Fund BTC before the rejection cases revoke its original delegation.
    await provideLiquidity(ctx, secondPoolTrader, btcPool.poolId, {
      maxBaseAmount: "0.05",
      maxQuoteAmount: "3000",
    });
  });
  afterAll(() => ctx?.close());

  it("accepts pool authority without changing funds or LP", async () => {
    const { poolId } = await createPool(ctx);
    const trader = await fundedTrader(ctx, {
      name: "succession-trader",
      poolIds: [poolId],
    });
    await provideLiquidity(ctx, trader, poolId);
    const before = await captureSuccessionState(ctx, trader, poolId);
    const options = { settlementDeadline: secondsFromNow(180) };
    const swap = await requestSwap(trader, poolId, options);
    const deposit = await requestDeposit(trader, poolId, options);
    const withdrawal = await requestWithdrawal(trader, poolId, {
      ...options,
      lpAmount: "0.001",
    });
    const pending = { swap, deposit, withdrawal, ...options };
    await expectSuccessionFundsLocked(trader, [swap, deposit, withdrawal], 8);

    await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
    const offered = await expectOperatorChangeProposed(
      ctx,
      poolId,
      before.authority,
    );
    await ctx.successor.client.governance.decide(poolId, "accept");

    await expectSuccessionRequestsCancelled(
      ctx,
      trader,
      poolId,
      pending,
      before.available,
    );
    await expectTransferredPool(ctx, trader, poolId, before, offered);
    await expectSuccessionPoolBacking(ctx, poolId);
  });

  it("keeps the original operator when the successor rejects", async () => {
    const { poolId } = btcPool;
    const before = await poolAuthority(ctx, poolId);
    await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
    const offered = await expectOperatorChangeProposed(ctx, poolId, before);

    await ctx.successor.client.governance.decide(poolId, "reject");

    await expectOperatorInvitationClosed(ctx, poolId, {
      action: "reject",
      offered,
    });
  });

  it("lets the DVV withdraw a pending proposal", async () => {
    const { poolId } = ethPool;
    const before = await poolAuthority(ctx, poolId);
    await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
    const offered = await expectOperatorChangeProposed(ctx, poolId, before);

    await ctx.dvv.client.governance.decide(poolId, "withdraw");

    await expectOperatorInvitationClosed(ctx, poolId, {
      action: "withdraw",
      offered,
    });
  });

  it("rejects acceptance by an operator who was not nominated", async () => {
    const { poolId } = btcPool;
    const before = await poolAuthority(ctx, poolId);
    await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
    const offered = await expectOperatorChangeProposed(ctx, poolId, before);

    try {
      await expect(
        ctx.operator.client.governance.decide(poolId, "accept"),
      ).rejects.toThrow(
        "HTTP 403: Only the nominated successor may decide this pool succession",
      );
      await expectOperatorProposalUnchanged(ctx, poolId, offered);
    } finally {
      await ctx.dvv.client.governance.decide(poolId, "withdraw");
    }
  });

  it("lets an active successor operate a second pool", async () => {
    await activateSuccessor(ctx, ethPool.poolId);
    await expectSuccessorOperatingPool(ctx, ethPool.poolId);
    const { poolId } = btcPool;
    const trader = secondPoolTrader;
    const before = await poolAuthority(ctx, poolId);

    await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
    const offered = await expectOperatorChangeProposed(ctx, poolId, before);
    await ctx.successor.client.governance.decide(poolId, "accept");
    await expectOperatorChangeCompleted(ctx, poolId, offered);
    await expectSuccessorOperatingPool(ctx, poolId);
    await ctx.successor.client.governance.approveAccess(poolId, trader.partyId);
    await expectSuccessorAccess(ctx, trader, poolId);
    const resumed = await ctx.successor.client.admin.setPoolPaused(
      poolId,
      false,
    );
    expect(resumed.paused).toBe(false);

    const swap = await requestSwap(trader, poolId);
    await settleRequests(ctx, poolId, { type: "swap", actor: ctx.successor });
    expect(
      (await waitForSwap(trader, swap.swapId, "SETTLED")).amountOut,
    ).toBeTruthy();
    await expectSuccessionPoolBacking(ctx, poolId);
  });
});
