import type { PoolDetail, PoolSnapshot, Swap } from "@canton-dex/client";
import assert from "node:assert/strict";
import type { Trader } from "../actions/index.js";
import type { RestartPolicyChange } from "../actions/restart.js";
import type { Context } from "../support/context.js";
import { units } from "../support/decimal.js";
import type { Snapshot } from "../support/ledger.js";
import { loadRestartState, type RestartVenue } from "../support/restart.js";

export async function expectBackendStopped(ctx: Context): Promise<void> {
  await assert.rejects(
    ctx.operator.client.me(),
    /The request did not complete/,
  );
}

async function expectRestartAllocations(
  trader: Trader,
  requests: readonly { allocationCids: readonly string[] }[],
  expected: {
    active: number;
    funded?: number;
    remainingAllocationIds?: readonly string[];
    locked?: { instrumentId: string; amount: string };
  },
): Promise<Snapshot> {
  const snapshot = await trader.ledger.snapshot(
    trader.partyId,
    requests.flatMap((request) => request.allocationCids),
  );
  assert.equal(snapshot.activeAllocationIds.size, expected.active);
  if (expected.funded !== undefined)
    assert.equal(snapshot.fundedAllocationIds.size, expected.funded);
  if (expected.locked)
    assert.equal(
      snapshot.locked.get(expected.locked.instrumentId),
      units(expected.locked.amount),
    );
  if (expected.remainingAllocationIds)
    for (const cid of snapshot.activeAllocationIds)
      assert.ok(expected.remainingAllocationIds.includes(cid));
  return snapshot;
}

function expectRestartFundsRestored(current: Snapshot): void {
  assert.deepEqual(
    current.available,
    new Map(
      Object.entries(loadRestartState().availableBefore).map(
        ([instrument, amount]) => [instrument, BigInt(amount)],
      ),
    ),
  );
  assert.ok([...current.locked.values()].every((amount) => amount === 0n));
}

export async function expectRestartedVenue(
  ctx: Context,
  venue: RestartVenue,
): Promise<void> {
  const state = loadRestartState();
  assert.equal(state.offlineComplete, true);
  for (const [trader, saved] of [
    [venue.trader, state],
    [venue.pendingTrader, state.pendingTrader],
  ] as const) {
    assert.deepEqual(
      await trader.client.onboarding.get(saved.onboarding.id),
      saved.onboarding,
    );
    assert.equal((await trader.client.me()).partyId, saved.party.partyId);
    const steps = await ctx.database.rows<{
      step_key: string;
      status: string;
      contract_id: string;
    }>(
      "SELECT step_key, status, contract_id FROM onboarding_steps WHERE onboarding_id = $1 ORDER BY step_key",
      [saved.onboarding.id],
    );
    assert.equal(steps.length, saved.onboarding.ledgerSteps.length);
    assert.equal(
      new Set(steps.map((step) => step.contract_id)).size,
      steps.length,
    );
    for (const step of steps) {
      assert.equal(step.status, "CONFIRMED");
      assert.equal(
        saved.onboarding.ledgerSteps.find(
          (savedStep) => savedStep.key === step.step_key,
        )?.contractId,
        step.contract_id,
      );
    }
  }
  for (const expected of state.policies) {
    const current = await ctx.operator.client.admin.settlements.policy(
      venue.poolId,
      expected.type,
    );
    // Reconciliation may refresh the timestamp, but every policy field must be retained.
    const { updatedAt: writtenAt, ...configuration } = expected;
    const { updatedAt: currentWrittenAt, ...currentConfiguration } = current;
    assert.deepEqual(currentConfiguration, configuration);
    const updatedAt = Date.parse(currentWrittenAt);
    assert.ok(!Number.isNaN(updatedAt));
    assert.ok(updatedAt >= Date.parse(writtenAt));
    const durable = await ctx.database.one<{
      automatic_enabled: boolean;
      batch_size: number;
      policy_version: string;
    }>(
      "SELECT automatic_enabled, batch_size, policy_version FROM pool_request_queues WHERE pool_id = $1 AND family = $2",
      [venue.poolId, expected.type],
    );
    assert.equal(durable.automatic_enabled, expected.automaticEnabled);
    assert.equal(durable.batch_size, expected.batchSize);
    assert.equal(Number(durable.policy_version), expected.version);
  }
}

export async function expectRestartPreservesPool(
  ctx: Context,
  venue: RestartVenue,
  current: PoolSnapshot,
): Promise<void> {
  const previous = loadRestartState().poolBefore;
  // Captured before any verification test trades; includes stateId, spotPrice and invariant.
  assert.deepEqual(current.reserves, previous.reserves);
  assert.equal(units(current.lpTokenSupply), units(previous.lpTokenSupply));
  await ctx.ledger.backing(venue.poolId);
}

async function expectDurableRestartSwap(
  ctx: Context,
  trader: Trader,
  swap: Swap,
  status: "WITHDRAWN" | "SETTLED",
): Promise<void> {
  const requests = await ctx.database.rows<{
    id: string;
    status: string;
    update_id: string;
  }>("SELECT id, status, update_id FROM requests WHERE id = ANY($1::uuid[])", [
    [swap.swapId],
  ]);
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.id, swap.swapId);
  assert.equal(request.status, status);
  assert.equal(request.update_id, swap.updateId);
  await ctx.ledger.transaction(request.update_id, [trader.partyId]);
  const preparations = await ctx.database.rows<{
    request_id: string;
    count: string;
  }>(
    `SELECT request_id, count(*) AS count FROM request_preparations
       WHERE action = 'SUBMIT' AND request_id = ANY($1::uuid[]) GROUP BY request_id`,
    [[swap.swapId]],
  );
  assert.equal(preparations.length, 1);
  assert.equal(preparations[0]!.request_id, swap.swapId);
  assert.equal(preparations[0]!.count, "1");
}

export function expectRestartPoliciesUpdated(
  changes: readonly RestartPolicyChange[],
): void {
  for (const { before, after } of changes)
    assert.equal(after.version, before.version + 1);
}

export async function expectRestartSwapsReady(
  ctx: Context,
  pool: PoolDetail,
  venue: RestartVenue,
): Promise<void> {
  assert.equal(venue.full.status, "READY");
  assert.equal(venue.partial.status, "READY");
  assert.equal(venue.pending.status, "READY");
  await expectRestartAllocations(venue.trader, [venue.full, venue.partial], {
    active: 4,
    funded: 2,
    locked: {
      instrumentId: pool.settings.baseInstrumentId.id,
      amount: "0.003",
    },
  });
  await expectRestartAllocations(venue.pendingTrader, [venue.pending], {
    active: 2,
    funded: 1,
    locked: {
      instrumentId: pool.settings.baseInstrumentId.id,
      amount: "0.001",
    },
  });
  const requestIds = [
    venue.full.swapId,
    venue.partial.swapId,
    venue.pending.swapId,
  ];
  const rows = await ctx.database.rows<{
    id: string;
    status: string;
    update_id: string;
  }>("SELECT id, status, update_id FROM requests WHERE id = ANY($1::uuid[])", [
    requestIds,
  ]);
  assert.equal(rows.length, requestIds.length);
  assert.ok(
    rows.every((row) => row.status === "READY" && row.update_id.length > 0),
  );
}

export async function expectRestartSwapsStillFunded(
  venue: RestartVenue,
): Promise<void> {
  await expectRestartAllocations(venue.trader, [venue.full, venue.partial], {
    active: 4,
  });
  await expectRestartAllocations(venue.pendingTrader, [venue.pending], {
    active: 2,
    funded: 1,
  });
}

export async function expectOfflineSwapFundsReturned(
  ctx: Context,
  venue: RestartVenue,
): Promise<void> {
  const current = await expectRestartAllocations(
    venue.trader,
    [venue.full, venue.partial],
    {
      active: 1,
      funded: 0,
      remainingAllocationIds: venue.partial.allocationCids,
    },
  );
  expectRestartFundsRestored(current);
  await expectRestartAllocations(venue.pendingTrader, [venue.pending], {
    active: 2,
    funded: 1,
  });
  // The stopped backend cannot reconcile either withdrawn request yet.
  const rows = await ctx.database.rows<{ status: string }>(
    "SELECT status FROM requests WHERE id = ANY($1::uuid[])",
    [[venue.full.swapId, venue.partial.swapId, venue.pending.swapId]],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["READY", "READY", "READY"],
  );
}

export async function expectOfflineSwapReconciled(
  ctx: Context,
  venue: RestartVenue,
  full: Swap,
): Promise<void> {
  assert.equal(full.updateId, loadRestartState().fullWithdrawalUpdateId);
  const current = await expectRestartAllocations(venue.trader, [full], {
    active: 0,
    funded: 0,
  });
  expectRestartFundsRestored(current);
  await expectDurableRestartSwap(ctx, venue.trader, full, "WITHDRAWN");
}

export async function expectRemainingRestartRecovery(
  venue: RestartVenue,
  partial: Swap,
): Promise<void> {
  assert.ok(
    !["SETTLED", "FAILED", "WITHDRAWN", "CANCELLED"].includes(partial.status),
  );
  await expectRestartAllocations(venue.trader, [partial], {
    active: 1,
    funded: 0,
    remainingAllocationIds: venue.partial.allocationCids,
  });
}

export async function expectRestartFundsRecovered(
  ctx: Context,
  venue: RestartVenue,
  partial: Swap,
): Promise<void> {
  assert.ok(partial.updateId);
  const current = await expectRestartAllocations(venue.trader, [partial], {
    active: 0,
  });
  expectRestartFundsRestored(current);
  await expectDurableRestartSwap(ctx, venue.trader, partial, "WITHDRAWN");
}

export async function expectRestartPendingSwap(
  venue: RestartVenue,
  pending: Swap,
): Promise<void> {
  assert.equal(pending.status, "READY");
  assert.equal(pending.swapId, venue.pending.swapId);
  assert.equal(pending.updateId, venue.pending.updateId);
  assert.deepEqual(pending.allocationCids, venue.pending.allocationCids);
  await expectRestartAllocations(venue.pendingTrader, [pending], {
    active: 2,
    funded: 1,
  });
}

export async function expectRestartTradingResumed(
  ctx: Context,
  venue: RestartVenue,
  settled: Swap,
): Promise<void> {
  assert.ok(settled.amountOut);
  await expectRestartAllocations(venue.pendingTrader, [settled], { active: 0 });
  await expectDurableRestartSwap(ctx, venue.pendingTrader, settled, "SETTLED");
  await ctx.ledger.backing(venue.poolId);
}
