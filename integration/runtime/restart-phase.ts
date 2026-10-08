import { createPool } from "../tools/actions/pools.js";
import { provideLiquidity } from "../tools/actions/requests.js";
import {
  configureRestartPolicies,
  queueRestartSwaps,
  withdrawOfflineSwap,
  withdrawOfflineSwapInput,
} from "../tools/actions/restart.js";
import { fundedTrader } from "../tools/actions/traders.js";
import {
  expectBackendStopped,
  expectOfflineSwapFundsReturned,
  expectRestartPoliciesUpdated,
  expectRestartSwapsReady,
  expectRestartSwapsStillFunded,
} from "../tools/assertions/restart.js";
import { withContext } from "../tools/support/context.js";
import { completeTogether } from "../tools/support/parallel.js";
import { restartingVenue } from "../tools/support/restart.js";
import waitForBackend from "./wait-backend.js";

const phase = process.env.INTEGRATION_RESTART_PHASE;
if (phase !== "prepare" && phase !== "offline")
  throw new Error("INTEGRATION_RESTART_PHASE must be prepare or offline");

if (phase === "prepare") await waitForBackend();
await withContext(async (ctx) => {
  if (phase === "prepare") {
    const pool = await createPool(ctx, { name: "Restart BTC/ETH" });
    const [trader, pendingTrader] = await completeTogether([
      fundedTrader(ctx, {
        name: "restart-withdrawals",
        poolIds: [pool.poolId],
      }),
      fundedTrader(ctx, { name: "restart-pending", poolIds: [pool.poolId] }),
    ]);
    await provideLiquidity(ctx, trader, pool.poolId);
    const policies = await configureRestartPolicies(ctx, pool.poolId);
    expectRestartPoliciesUpdated(policies);
    const venue = await queueRestartSwaps(
      ctx,
      trader,
      pendingTrader,
      pool.poolId,
      policies,
    );
    await expectRestartSwapsReady(ctx, pool, venue);
  } else {
    const venue = await restartingVenue(ctx);
    await expectBackendStopped(ctx);
    await expectRestartSwapsStillFunded(venue);
    await withdrawOfflineSwap(venue);
    await withdrawOfflineSwapInput(venue);
    await expectOfflineSwapFundsReturned(ctx, venue);
    await expectBackendStopped(ctx);
  }
});
console.log(`Restart ${phase} completed`);
