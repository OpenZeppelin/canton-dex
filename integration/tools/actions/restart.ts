import type { PoolSnapshot, SettlementPolicy } from "@canton-dex/client";
import type { Context } from "../support/context.js";
import { eventually, secondsFromNow } from "../support/eventually.js";
import {
  loadRestartState,
  saveRestartPreparation,
  saveRestartState,
  type RestartVenue,
} from "../support/restart.js";
import { withdrawAllocation } from "./ledger.js";
import { requestSwap } from "./requests.js";
import type { Trader } from "./traders.js";

export interface RestartPolicyChange {
  before: SettlementPolicy;
  after: SettlementPolicy;
}

export async function configureRestartPolicies(
  ctx: Context,
  poolId: string,
): Promise<RestartPolicyChange[]> {
  const api = ctx.operator.client.admin.settlements;
  const changes: RestartPolicyChange[] = [];
  for (const [type, automaticEnabled, requestedBatchSize] of [
    ["swap", false, 3],
    ["deposit", true, 2],
    ["withdraw", false, 1],
  ] as const) {
    const before = await api.policy(poolId, type);
    const after = await api.updatePolicy(poolId, type, {
      automaticEnabled,
      batchSize: Math.min(before.maxBatchSize, requestedBatchSize),
      expectedVersion: before.version,
    });
    changes.push({ before, after });
  }
  return changes;
}

export async function queueRestartSwaps(
  ctx: Context,
  trader: Trader,
  pendingTrader: Trader,
  poolId: string,
  changes: readonly RestartPolicyChange[],
): Promise<RestartVenue> {
  const poolBefore = await restartPoolSnapshot(ctx, poolId);
  const availableBefore = (await trader.ledger.snapshot(trader.partyId))
    .available;
  // Keep one request inside its quote's full window throughout the outage.
  const pending = await requestSwap(pendingTrader, poolId);
  const full = await requestSwap(trader, poolId, {
    amountIn: "0.001",
    settlementDeadline: secondsFromNow(45),
  });
  const partial = await requestSwap(trader, poolId, {
    amountIn: "0.002",
    settlementDeadline: secondsFromNow(45),
  });
  saveRestartPreparation(trader, pendingTrader, {
    poolId,
    policies: changes.map((change) => change.after),
    poolBefore,
    availableBefore,
    full,
    partial,
    pending,
  });
  return { trader, poolId, full, partial, pendingTrader, pending };
}

export async function restartPoolSnapshot(
  ctx: Context,
  poolId: string,
): Promise<PoolSnapshot> {
  return (await ctx.operator.client.admin.settlements.monitoring(poolId)).pool;
}

export async function withdrawOfflineSwap(venue: RestartVenue): Promise<void> {
  const deadline = Math.max(
    Date.parse(venue.full.settlementDeadline),
    Date.parse(venue.partial.settlementDeadline),
  );
  await eventually(
    () => Promise.resolve(Date.now()),
    (now) => now > deadline + 1_000,
    {
      label: "Ledger allocation settlement deadline",
      timeoutMs: 65_000,
      pollMs: 250,
    },
  );
  const state = loadRestartState();
  for (const cid of venue.full.allocationCids) {
    const transaction = await withdrawAllocation(venue.trader, cid);
    state.fullWithdrawalUpdateId = transaction.updateId;
    saveRestartState(state);
  }
}

export async function withdrawOfflineSwapInput(
  venue: RestartVenue,
): Promise<void> {
  const snapshot = await venue.trader.ledger.snapshot(
    venue.trader.partyId,
    venue.partial.allocationCids,
  );
  const funded = venue.partial.allocationCids.filter((cid) =>
    snapshot.fundedAllocationIds.has(cid),
  );
  if (funded.length !== 1)
    throw new Error("Expected one funded input for the pending swap");
  await withdrawAllocation(venue.trader, funded[0]!);
  const state = loadRestartState();
  state.offlineComplete = true;
  saveRestartState(state);
}

export function remainingRestartSwap(venue: RestartVenue) {
  return eventually(
    () => venue.trader.client.swaps.get(venue.partial.swapId),
    (request) => request.canWithdraw,
    { label: "Recovery of the remaining unfunded output allocation" },
  );
}
