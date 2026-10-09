import type { Context } from "../support/context.js";
import { eventually } from "../support/eventually.js";

/** Activate the successor on one fixture pool before transferring another. */
export async function activateSuccessor(
  ctx: Context,
  poolId: string,
): Promise<void> {
  await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
  await ctx.successor.client.governance.decide(poolId, "accept");
  await eventually(
    () => ctx.successor.client.governance.status(),
    (status) =>
      status.operating &&
      status.pools.some(
        (pool) =>
          pool.poolId === poolId &&
          pool.currentOperator === ctx.successor.partyId &&
          pool.operatorReady &&
          pool.delegated &&
          !pool.operatorChangePending,
      ),
    { label: "Successor active on its first pool" },
  );
}
