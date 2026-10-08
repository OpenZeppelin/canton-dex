import { it } from "vitest";
import { approvePool, proposePool } from "../../tools/actions/pools.js";
import {
  expectConfiguredPool,
  expectPendingPoolProposal,
} from "../../tools/assertions/pools.js";
import { withContext } from "../../tools/support/context.js";

it("creates the configured pool when the DVV approves its proposal", () =>
  withContext(async (ctx) => {
    const proposal = await proposePool(ctx, { name: "BTC/ETH", feeBps: "30" });
    await expectPendingPoolProposal(ctx, proposal);

    const accepted = await approvePool(ctx, proposal.proposalId, {
      initialRatio: "20",
    });

    await expectConfiguredPool(ctx, proposal, accepted, {
      name: "BTC/ETH",
      feeBps: "30",
      initialRatio: "20",
    });
  }));
