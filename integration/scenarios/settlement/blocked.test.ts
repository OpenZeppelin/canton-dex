import { afterAll, beforeAll, describe, it } from "vitest";
import {
  depositsAroundPriceMove,
  settlementFixture,
} from "../../tools/actions/settlement-fixtures.js";
import {
  deferDeposit,
  requeueDeposit,
  runSettlement,
  setSettlementPolicy,
  settleRequests,
} from "../../tools/actions/index.js";
import {
  expectBlockedDepositQueue,
  expectDepositAdvanced,
  expectDepositDeferred,
  expectDepositRequeued,
} from "../../tools/assertions/settlements.js";

describe("Blocked deposits", () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  beforeAll(async () => {
    fixture = await settlementFixture({
      names: ["blocked-provider", "blocked-depositor"],
      pool: { initialRatio: "25" },
      liquidity: { maxBaseAmount: "0.04", maxQuoteAmount: "1" },
    });
    for (const type of ["deposit", "swap"] as const)
      await setSettlementPolicy(fixture.ctx, fixture.pool.poolId, type, {
        automaticEnabled: false,
        batchSize: 2,
      });
  });
  afterAll(() => fixture?.ctx.close());

  it("defers a blocked deposit so its successor can settle", async () => {
    const {
      ctx,
      pool,
      traders: [provider],
    } = fixture;
    const trader = fixture.traders[1]!;
    const queue = await depositsAroundPriceMove(fixture);

    const rejected = await runSettlement(ctx, pool.poolId, {
      expected: "REJECTED",
    });

    await expectBlockedDepositQueue(ctx, pool.poolId, provider, trader, {
      ...queue,
      rejected,
    });

    await deferDeposit(ctx, pool.poolId, queue.first);

    await expectDepositDeferred(ctx, trader, queue.first);
    const settled = await settleRequests(ctx, pool.poolId, { type: "deposit" });
    await expectDepositAdvanced(
      ctx,
      trader,
      pool.poolId,
      settled,
      queue.second,
      { base: "0.005", quote: "0.125" },
    );

    await requeueDeposit(ctx, pool.poolId, queue.first);

    await expectDepositRequeued(
      ctx,
      trader,
      pool.poolId,
      queue.first,
      queue.second,
    );
  });
});
