import type { PoolSnapshot } from "@canton-dex/client";
import { afterAll, beforeAll, describe, it } from "vitest";
import { cancelSwap } from "../../tools/actions/requests.js";
import {
  remainingRestartSwap,
  restartPoolSnapshot,
} from "../../tools/actions/restart.js";
import { settleRequests } from "../../tools/actions/settlements.js";
import { waitForSwap } from "../../tools/actions/wait.js";
import {
  expectOfflineSwapReconciled,
  expectRemainingRestartRecovery,
  expectRestartFundsRecovered,
  expectRestartedVenue,
  expectRestartPendingSwap,
  expectRestartPreservesPool,
  expectRestartTradingResumed,
} from "../../tools/assertions/restart.js";
import { createContext, type Context } from "../../tools/support/context.js";
import {
  restartingVenue,
  type RestartVenue,
} from "../../tools/support/restart.js";

let ctx: Context;
let venue: RestartVenue;
let poolAfterRestart: PoolSnapshot;

beforeAll(async () => {
  // runtime/restart-phase.ts prepares this venue and withdraws funds while the backend is stopped.
  ctx = await createContext();
  venue = await restartingVenue(ctx);
  // Observe the restart before any test can change the pool by settling a swap.
  poolAfterRestart = await restartPoolSnapshot(ctx, venue.poolId);
});
afterAll(async () => ctx?.close());

describe("Backend restart", () => {
  it("preserves policies and a pending swap that can complete after restart", async () => {
    await expectRestartedVenue(ctx, venue);
    await expectRestartPreservesPool(ctx, venue, poolAfterRestart);
    const pending = await waitForSwap(
      venue.pendingTrader,
      venue.pending.swapId,
      "READY",
    );
    await expectRestartPendingSwap(venue, pending);

    await settleRequests(ctx, venue.poolId, {
      request: { type: "swap", requestId: pending.swapId },
    });
    const settled = await waitForSwap(
      venue.pendingTrader,
      pending.swapId,
      "SETTLED",
    );
    await expectRestartTradingResumed(ctx, venue, settled);
  });

  it("reconciles a swap fully withdrawn on the ledger during the outage", async () => {
    const returned = await waitForSwap(
      venue.trader,
      venue.full.swapId,
      "WITHDRAWN",
    );
    await expectOfflineSwapReconciled(ctx, venue, returned);
  });

  it("reconciles a partial ledger withdrawal and recovers its remaining allocation", async () => {
    const remaining = await remainingRestartSwap(venue);
    await expectRemainingRestartRecovery(venue, remaining);

    const recovered = await cancelSwap(venue.trader, remaining.swapId);
    await expectRestartFundsRecovered(ctx, venue, recovered);
  });
});
