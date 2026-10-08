import { afterAll, beforeAll, describe, it } from "vitest";
import {
  provideLiquidity,
  requestDeposit,
  requestWithdrawal,
  settleRequests,
  setSettlementPolicy,
  type Trader,
} from "../../tools/actions/index.js";
import { settlementFixture } from "../../tools/actions/settlement-fixtures.js";
import { expectBalance } from "../../tools/assertions/funds.js";
import { expectLiquidityPosition } from "../../tools/assertions/liquidity.js";
import { expectRequestRecorded } from "../../tools/assertions/requests.js";
import {
  captureLiquidityBatchState,
  expectDepositBatchResult,
  expectWithdrawalBatchResult,
} from "../../tools/assertions/settlements.js";

describe("Liquidity batches", () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  let bob: Trader;
  let carol: Trader;
  let traders: readonly [Trader, Trader];

  beforeAll(async () => {
    fixture = await settlementFixture({
      names: [
        "liquidity-batch-alice",
        "liquidity-batch-bob",
        "liquidity-batch-carol",
      ],
      pool: { initialRatio: "25" },
      // sqrt(0.04 * 1) = 0.2 LP, including the permanent minimum.
      liquidity: { maxBaseAmount: "0.04", maxQuoteAmount: "1", slippageBps: 0 },
    });
    const { ctx, pool } = fixture;
    bob = fixture.traders[1]!;
    carol = fixture.traders[2]!;
    traders = [bob, carol];
    for (const type of ["deposit", "withdraw"] as const) {
      await setSettlementPolicy(ctx, pool.poolId, type, {
        automaticEnabled: false,
        batchSize: 2,
      });
    }
    await Promise.all([
      expectBalance(bob, pool.settings.baseInstrumentId, "0.1"),
      expectBalance(carol, pool.settings.quoteInstrumentId, "2"),
    ]);
    await provideLiquidity(ctx, bob, pool.poolId, {
      maxBaseAmount: "0.01",
      maxQuoteAmount: "0.25",
      slippageBps: 0,
    });
    await provideLiquidity(ctx, carol, pool.poolId, {
      maxBaseAmount: "0.02",
      maxQuoteAmount: "0.5",
      slippageBps: 0,
    });
  });
  afterAll(() => fixture?.ctx.close());

  it("settles deposits in arrival order and mints each trader's LP", async () => {
    const { ctx, pool } = fixture;
    const before = await captureLiquidityBatchState(ctx, pool.poolId, traders);
    const first = await requestDeposit(bob, pool.poolId, {
      maxBaseAmount: "0.01",
      maxQuoteAmount: "0.25",
      slippageBps: 0,
    });
    const second = await requestDeposit(carol, pool.poolId, {
      maxBaseAmount: "0.02",
      maxQuoteAmount: "0.5",
      slippageBps: 0,
    });
    await expectRequestRecorded(ctx, bob, first);
    await expectRequestRecorded(ctx, carol, second);

    const batch = await settleRequests(ctx, pool.poolId, { type: "deposit" });

    await expectDepositBatchResult(ctx, pool, before, batch, [
      {
        trader: bob,
        request: first,
        base: "0.01",
        quote: "0.25",
        lp: "0.05",
      },
      {
        trader: carol,
        request: second,
        base: "0.02",
        quote: "0.5",
        lp: "0.1",
      },
    ]);
  });

  it("settles withdrawals in arrival order and burns each trader's LP", async () => {
    const { ctx, pool } = fixture;
    const before = await captureLiquidityBatchState(ctx, pool.poolId, traders);
    // Each LP represents 0.2 BTC and 5 ETH in this proportional pool.
    const first = await requestWithdrawal(bob, pool.poolId, {
      lpAmount: "0.02",
      slippageBps: 0,
    });
    const second = await requestWithdrawal(carol, pool.poolId, {
      lpAmount: "0.04",
      slippageBps: 0,
    });
    await expectLiquidityPosition(bob, pool.poolId, { allocatedLp: "0.02" });
    await expectLiquidityPosition(carol, pool.poolId, { allocatedLp: "0.04" });
    await expectRequestRecorded(ctx, bob, first);
    await expectRequestRecorded(ctx, carol, second);

    const batch = await settleRequests(ctx, pool.poolId, { type: "withdraw" });

    await expectWithdrawalBatchResult(ctx, pool, before, batch, [
      {
        trader: bob,
        request: first,
        burned: "0.02",
        base: "0.004",
        quote: "0.1",
      },
      {
        trader: carol,
        request: second,
        burned: "0.04",
        base: "0.008",
        quote: "0.2",
      },
    ]);
  });
});
