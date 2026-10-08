import { afterAll, beforeAll, describe, it } from "vitest";
import {
  setSettlementPolicy,
  settleRequests,
} from "../../tools/actions/index.js";
import {
  queueSwaps,
  settlementFixture,
} from "../../tools/actions/settlement-fixtures.js";
import {
  expectReadySwapQueue,
  expectSwapBatch,
} from "../../tools/assertions/settlements.js";

describe("Manual settlement", () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  beforeAll(async () => {
    fixture = await settlementFixture({
      names: ["settlement-alice"],
      liquidity: { maxBaseAmount: "0.05", maxQuoteAmount: "1" },
    });
  });
  afterAll(() => fixture?.ctx.close());

  it("settles two swaps in arrival order", async () => {
    const {
      ctx,
      pool,
      traders: [alice],
    } = fixture;
    await setSettlementPolicy(ctx, pool.poolId, "swap", {
      automaticEnabled: false,
      batchSize: 2,
    });
    const requests = await queueSwaps(alice, pool.poolId, 2);
    await expectReadySwapQueue(ctx, pool.poolId, requests);

    const batch = await settleRequests(ctx, pool.poolId);

    await expectSwapBatch(ctx, pool.poolId, alice, batch, requests);
  });
});
