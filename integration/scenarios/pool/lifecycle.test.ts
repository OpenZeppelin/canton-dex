import { describe, expect, it } from "vitest";
import {
  poolAccessApplicant,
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
import { withContext } from "../../tools/support/context.js";

describe("Pools", () => {
  it("shows the confirmed catalogue and details to a visitor", () =>
    withContext(async (ctx) => {
      const visitor = await ctx.user("catalogue-visitor");

      const catalogue = await visitor.client.pools.list();

      expect(catalogue).toHaveLength(2);
      await expectConfirmedPoolCatalogue(ctx, visitor, catalogue);
    }));

  it("gives the trader access when the operator approves their request", () =>
    withContext(async (ctx) => {
      const { trader, targetPoolId } = await poolAccessApplicant(ctx);
      const request = await trader.client.pools.requestAccess(targetPoolId);
      await expectPendingPoolAccessRequest(ctx, trader, request);

      await ctx.operator.client.governance.decideAccessRequest(
        request.id,
        "approve",
      );

      await expectApprovedPoolAccess(ctx, trader, request);
    }));

  it("releases the pair when the DVV rejects its proposal", () =>
    withContext((ctx) =>
      withPendingPoolProposal(ctx, async (proposal) => {
        await ctx.dvv.client.governance.decidePoolProposal(
          proposal.proposalId,
          {
            action: "reject",
          },
        );

        await expectPoolProposalReleased(ctx, proposal, {
          status: "REJECTED",
          observer: ctx.dvv,
        });
      }),
    ));

  it("releases the pair when the operator withdraws its proposal", () =>
    withContext((ctx) =>
      withPendingPoolProposal(ctx, async (proposal) => {
        await ctx.operator.client.admin.withdrawPoolProposal(
          proposal.proposalId,
        );

        await expectPoolProposalReleased(ctx, proposal, {
          status: "WITHDRAWN",
          observer: ctx.operator,
        });
      }),
    ));

  it("prevents a trader from approving a pool proposal", () =>
    withContext((ctx) =>
      withPendingPoolProposal(ctx, async (proposal) => {
        const trader = await ctx.user("pool-permissions");

        await expect(
          trader.client.governance.decidePoolProposal(proposal.proposalId, {
            action: "accept",
            initialRatio: "20",
          }),
        ).rejects.toThrow("HTTP 403: Only the DVV may review pool proposals");

        await expectPendingPoolProposal(ctx, proposal);
      }),
    ));

  it("reserves the pair once when two proposals arrive together", () =>
    withContext((ctx) =>
      withConcurrentPoolProposals(ctx, async (results) => {
        await expectSinglePoolReservation(ctx, results);
      }),
    ));
});
