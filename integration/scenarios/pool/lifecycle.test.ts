import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  withConcurrentPoolProposals,
  withPendingPoolProposal,
} from "../../tools/actions/pool-scenarios.js";
import {
  expectApprovedPoolAccess,
  expectConfirmedPoolCatalogue,
  expectPendingPoolAccessRequest,
  expectPendingPoolProposal,
  expectPoolProposalReleased,
  expectSinglePoolReservation,
} from "../../tools/assertions/pools.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { createPool } from "../../tools/actions/pools.js";
import { fundedTrader, type Trader } from "../../tools/actions/traders.js";
import { provideLiquidity } from "../../tools/actions/requests.js";

describe("Pools", () => {
  let ctx: Context;
  let initialPoolId: string;
  let targetPoolId: string;
  let provider: Trader;
  beforeAll(async () => {
    ctx = await createContext();
    ({ poolId: initialPoolId } = await createPool(ctx, {
      quoteSymbol: "USDC",
      initialRatio: "60000",
    }));
    ({ poolId: targetPoolId } = await createPool(ctx, {
      baseSymbol: "ETH",
      quoteSymbol: "USDC",
      initialRatio: "3000",
    }));
    provider = await fundedTrader(ctx, {
      name: "pool-provider",
      poolIds: [initialPoolId],
    });
    await provideLiquidity(ctx, provider, initialPoolId, {
      maxBaseAmount: "0.01",
      maxQuoteAmount: "600",
    });
  });
  afterAll(async () => ctx?.close());

  it("shows the confirmed catalogue and details to a visitor", async () => {
    const visitor = await ctx.user("catalogue-visitor");

    const catalogue = await visitor.client.pools.list();

    expect(catalogue).toHaveLength(2);
    await expectConfirmedPoolCatalogue(ctx, visitor, catalogue);
  });

  it("gives the trader access when the operator approves their request", async () => {
    const trader = provider;
    const request = await trader.client.pools.requestAccess(targetPoolId);
    await expectPendingPoolAccessRequest(ctx, trader, request);

    await ctx.operator.client.governance.decideAccessRequest(
      request.id,
      "approve",
    );

    await expectApprovedPoolAccess(ctx, trader, request);
  });

  it("releases the pair when the DVV rejects its proposal", () =>
    withPendingPoolProposal(ctx, async (proposal) => {
      await ctx.dvv.client.governance.decidePoolProposal(proposal.proposalId, {
        action: "reject",
      });

      await expectPoolProposalReleased(ctx, proposal, {
        status: "REJECTED",
        observer: ctx.dvv,
      });
    }));

  it("releases the pair when the operator withdraws its proposal", () =>
    withPendingPoolProposal(ctx, async (proposal) => {
      await ctx.operator.client.admin.withdrawPoolProposal(proposal.proposalId);

      await expectPoolProposalReleased(ctx, proposal, {
        status: "WITHDRAWN",
        observer: ctx.operator,
      });
    }));

  it("prevents a trader from approving a pool proposal", () =>
    withPendingPoolProposal(ctx, async (proposal) => {
      const trader = await ctx.user("pool-permissions");
      const factories = await ctx.dvv.client.governance.poolProposalOptions();

      await expect(
        trader.client.governance.decidePoolProposal(proposal.proposalId, {
          action: "accept",
          initialRatio: "20",
          lpAllocationFactory: factories.allocationFactories[0]!.contractId,
          lpSettlementFactory: factories.settlementFactories[0]!.contractId,
        }),
      ).rejects.toThrow("HTTP 403: Only the DVV may review pool proposals");

      await expectPendingPoolProposal(ctx, proposal);
    }));

  it("reserves the pair once when two proposals arrive together", () =>
    withConcurrentPoolProposals(ctx, async (results) => {
      await expectSinglePoolReservation(ctx, results);
    }));
});
