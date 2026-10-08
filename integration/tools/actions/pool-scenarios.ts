import type { PoolProposal } from "@canton-dex/client";
import type { Context } from "../support/context.js";
import { diagnostic, eventually } from "../support/eventually.js";
import { poolProposalInput } from "../support/pool-fixtures.js";
import { onboardTrader, type Trader } from "./traders.js";
import { waitForPoolProposal } from "./wait.js";

/** Every case releases its pending BTC/ETH proposal, including when an assertion fails. */
export async function withPendingPoolProposal(
  ctx: Context,
  run: (proposal: PoolProposal) => Promise<void>,
): Promise<void> {
  const input = poolProposalInput(
    await ctx.operator.client.admin.poolCreationOptions(),
  );
  const proposal = await ctx.operator.client.admin.createPoolProposal(input);
  let failed = false;
  try {
    await run(
      await waitForPoolProposal(ctx.operator, proposal.proposalId, "PENDING"),
    );
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await releasePendingPoolProposal(ctx, proposal.proposalId);
    } catch (error) {
      if (!failed) throw error;
      console.warn(
        `Cleanup for proposal ${proposal.proposalId} also failed: ${diagnostic(error instanceof Error ? error.message : error)}`,
      );
    }
  }
}

async function releasePendingPoolProposal(
  ctx: Context,
  id: string,
): Promise<void> {
  const timeoutMs = 15_000;
  const deadline = Date.now() + timeoutMs;
  const options = { signal: AbortSignal.timeout(timeoutMs) };
  const read = () => ctx.operator.client.admin.getPoolProposal(id, options);
  const current = await eventually(
    read,
    (proposal) =>
      !proposal.decisionPending &&
      ["PENDING", "WITHDRAWN", "REJECTED", "FAILED", "CREATED"].includes(
        proposal.status,
      ),
    { timeoutMs, label: `Proposal ${id} ready for cleanup` },
  );
  if (current.status === "CREATED")
    throw new Error(
      `Proposal ${id} created a pool and cannot release its pair: ${diagnostic(current)}`,
    );
  if (current.status === "PENDING") {
    await ctx.operator.client.admin.withdrawPoolProposal(id, options);
    await eventually(
      read,
      (proposal) =>
        !proposal.decisionPending &&
        ["WITHDRAWN", "REJECTED", "FAILED"].includes(proposal.status),
      {
        timeoutMs: Math.max(1, deadline - Date.now()),
        label: `Proposal ${id} pair released`,
      },
    );
  }
}

export async function poolAccessApplicant(ctx: Context) {
  const pools = await ctx.operator.client.pools.list();
  if (pools.length < 2)
    throw new Error("Pool access needs two bootstrap pools");
  const initialPoolId = pools[0]!.poolId;
  const targetPoolId = pools[1]!.poolId;
  const trader = await onboardTrader(ctx, { poolIds: [initialPoolId] });
  return { trader, targetPoolId };
}

async function poolAccess(trader: Trader, poolId: string) {
  const access = (await trader.client.pools.access()).find(
    (item) => item.poolId === poolId,
  );
  if (!access)
    throw new Error(`Pool ${poolId} is missing from the access catalogue`);
  return access;
}

export async function waitForPoolAccess(trader: Trader, poolId: string) {
  return eventually(
    () => poolAccess(trader, poolId),
    (item) => item.hasAccess && item.request?.status === "APPROVED",
    { label: "Confirmed trader pool access" },
  );
}

/** Keep every accepted proposal available for cleanup, even when duplicate submission is a bug. */
export async function withConcurrentPoolProposals(
  ctx: Context,
  run: (
    results: readonly PromiseSettledResult<PoolProposal>[],
  ) => Promise<void>,
): Promise<void> {
  const input = poolProposalInput(
    await ctx.operator.client.admin.poolCreationOptions(),
  );
  const results = await Promise.allSettled([
    ctx.operator.client.admin.createPoolProposal(input),
    ctx.operator.client.admin.createPoolProposal(input),
  ]);
  let failed = false;
  try {
    await run(results);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    const cleanup = await Promise.allSettled(
      results.flatMap((result) =>
        result.status === "fulfilled"
          ? [releasePendingPoolProposal(ctx, result.value.proposalId)]
          : [],
      ),
    );
    for (const result of cleanup) {
      if (result.status !== "rejected") continue;
      if (!failed) throw result.reason;
      console.warn(
        `Concurrent pool proposal cleanup also failed: ${diagnostic(result.reason instanceof Error ? result.reason.message : result.reason)}`,
      );
    }
  }
}
