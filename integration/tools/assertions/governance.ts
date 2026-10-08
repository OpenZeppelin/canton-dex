import type {
  DepositRequest,
  GovernancePool,
  PoolSnapshot,
  Swap,
  WithdrawalRequest,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Trader } from "../actions/index.js";
import {
  waitForDeposit,
  waitForSwap,
  waitForWithdrawal,
} from "../actions/wait.js";
import type { Context } from "../support/context.js";
import { units } from "../support/decimal.js";
import { eventually } from "../support/eventually.js";
import { text } from "../support/json.js";
import {
  PoolAccess,
  PoolConfig,
  VenueDelegation,
  VenueDelegationProposal,
} from "../support/ledger.js";

export interface PoolAuthority {
  config: { contractId: string; argument: unknown; operator: string };
  delegationOperators: readonly string[];
  proposalIds: readonly string[];
}

export interface SuccessionEvidence {
  authority: PoolAuthority;
  available: ReadonlyMap<string, bigint>;
  pool: PoolSnapshot;
  otherOperatorPoolIds: readonly string[];
}

export async function captureSuccessionState(
  ctx: Context,
  trader: Trader,
  poolId: string,
): Promise<SuccessionEvidence> {
  const monitoring =
    await ctx.operator.client.admin.settlements.monitoring(poolId);
  return {
    authority: await poolAuthority(ctx, poolId),
    available: (await trader.ledger.snapshot(trader.partyId)).available,
    pool: monitoring.pool,
    otherOperatorPoolIds: (await ctx.operator.client.admin.listPools())
      .map((item) => item.poolId)
      .filter((id) => id !== poolId)
      .sort(),
  };
}

export async function governancePool(
  ctx: Context,
  poolId: string,
): Promise<GovernancePool> {
  const pool = (await ctx.dvv.client.governance.status()).pools.find(
    (item) => item.poolId === poolId,
  );
  if (!pool) throw new Error(`Governance status omitted pool ${poolId}`);
  return pool;
}

async function completedOperatorChange(
  ctx: Context,
  poolId: string,
): Promise<GovernancePool> {
  return eventually(
    () => governancePool(ctx, poolId),
    (pool) =>
      !pool.operatorChangePending &&
      pool.operatorReady &&
      pool.delegated &&
      pool.proposal === null,
    { label: "Successor activation and release of previous requests" },
  );
}

/** All appointment contracts are observed by the DVV at the same ledger offset. */
export async function poolAuthority(
  ctx: Context,
  poolId: string,
): Promise<PoolAuthority> {
  const offset = await ctx.ledger.ledgerEnd();
  const [configurations, delegations, proposals] = await Promise.all([
    ctx.ledger.activeContracts(ctx.dvv.partyId, PoolConfig, offset),
    ctx.ledger.activeContracts(ctx.dvv.partyId, VenueDelegation, offset),
    ctx.ledger.activeContracts(
      ctx.dvv.partyId,
      VenueDelegationProposal,
      offset,
    ),
  ]);
  const forPool = <T extends { createArgument: unknown }>(
    events: readonly T[],
  ) =>
    events.filter((event) => text(event.createArgument, "poolCid") === poolId);
  const configs = forPool(configurations);
  expect(configs).toHaveLength(1);
  const config = configs[0]!;
  return {
    config: {
      contractId: config.contractId,
      argument: config.createArgument,
      operator: text(config.createArgument, "venueOperator"),
    },
    delegationOperators: forPool(delegations).map((event) =>
      text(event.createArgument, "venueOperator"),
    ),
    proposalIds: forPool(proposals).map((event) => event.contractId),
  };
}

/** A proposal recreates the config without changing any of its ledger arguments. */
export function expectConfigurationRecreated(
  previous: PoolAuthority,
  current: PoolAuthority,
): void {
  expect(current.config.contractId).not.toBe(previous.config.contractId);
  expect(current.config.argument).toEqual(previous.config.argument);
}

export async function expectOperatorChangeProposed(
  ctx: Context,
  poolId: string,
  previous: PoolAuthority,
): Promise<PoolAuthority> {
  expect(await governancePool(ctx, poolId)).toMatchObject({
    paused: true,
    delegated: false,
    operatorChangePending: true,
    currentOperator: ctx.operator.partyId,
    proposal: {
      previousOperator: ctx.operator.partyId,
      successor: ctx.successor.partyId,
    },
  });
  await expectPausedOperatorChange(ctx, poolId, ctx.operator.partyId);
  const offered = await poolAuthority(ctx, poolId);
  expect(offered.delegationOperators).toHaveLength(0);
  expect(offered.proposalIds).toHaveLength(1);
  expectConfigurationRecreated(previous, offered);
  return offered;
}

export async function expectOperatorProposalUnchanged(
  ctx: Context,
  poolId: string,
  offered: PoolAuthority,
): Promise<void> {
  expect(await poolAuthority(ctx, poolId)).toEqual(offered);
  expect(await governancePool(ctx, poolId)).toMatchObject({
    currentOperator: ctx.operator.partyId,
    operatorChangePending: true,
    proposal: {
      previousOperator: ctx.operator.partyId,
      successor: ctx.successor.partyId,
    },
  });
}

export async function expectSuccessorOperatingPool(
  ctx: Context,
  poolId: string,
): Promise<void> {
  const status = await ctx.successor.client.governance.status();
  expect(status.operating).toBe(true);
  expect(status.pools.find((pool) => pool.poolId === poolId)).toMatchObject({
    currentOperator: ctx.successor.partyId,
    operatorReady: true,
    delegated: true,
    operatorChangePending: false,
    proposal: null,
  });
}

export async function expectOperatorInvitationClosed(
  ctx: Context,
  poolId: string,
  expected: { action: "reject" | "withdraw"; offered: PoolAuthority },
): Promise<GovernancePool> {
  const current = await governancePool(ctx, poolId);
  expect(current).toMatchObject({
    currentOperator: ctx.operator.partyId,
    operatorReady: true,
    paused: true,
    delegated: false,
    proposal: null,
    lastDecision: {
      action: expected.action,
      actor:
        expected.action === "withdraw"
          ? ctx.dvv.partyId
          : ctx.successor.partyId,
      successor: ctx.successor.partyId,
    },
  });
  expect(current.lastDecision?.decidedAt).toBeTruthy();
  await expectPausedOperatorChange(ctx, poolId, ctx.operator.partyId);
  const authority = await poolAuthority(ctx, poolId);
  expect(authority.config.contractId).toBe(expected.offered.config.contractId);
  expect(authority.config.operator).toBe(ctx.operator.partyId);
  expect(authority.delegationOperators).toHaveLength(0);
  expect(authority.proposalIds).toHaveLength(0);
  return current;
}

export async function expectOperatorChangeCompleted(
  ctx: Context,
  poolId: string,
  offered: PoolAuthority,
): Promise<PoolAuthority> {
  expect(await completedOperatorChange(ctx, poolId)).toMatchObject({
    currentOperator: ctx.successor.partyId,
    paused: true,
    delegated: true,
    lastDecision: {
      action: "accept",
      actor: ctx.successor.partyId,
      successor: ctx.successor.partyId,
    },
  });
  const authority = await poolAuthority(ctx, poolId);
  expect(authority.config.contractId).not.toBe(offered.config.contractId);
  expect(authority.config.operator).toBe(ctx.successor.partyId);
  expect(authority.proposalIds).toHaveLength(0);
  expect(authority.delegationOperators).toEqual([ctx.successor.partyId]);
  await expectDurableOperatorChange(ctx, poolId, authority.config.contractId);
  return authority;
}

async function expectPausedOperatorChange(
  ctx: Context,
  poolId: string,
  previousOperator: string,
): Promise<void> {
  const row = await ctx.database.one<{
    paused_at: Date | null;
    operator_change_from: string | null;
  }>("SELECT paused_at, operator_change_from FROM pools WHERE pool_id = $1", [
    poolId,
  ]);
  expect(row.paused_at).not.toBeNull();
  expect(row.operator_change_from).toBe(previousOperator);
}

async function expectDurableOperatorChange(
  ctx: Context,
  poolId: string,
  configId: string,
): Promise<void> {
  const durable = await ctx.database.one<{
    config_id: string;
    operator_change_from: string | null;
  }>("SELECT config_id, operator_change_from FROM pools WHERE pool_id = $1", [
    poolId,
  ]);
  expect(durable.config_id).toBe(configId);
  expect(durable.operator_change_from).toBeNull();
}

export function expectSuccessionPreservesPool(
  previous: PoolSnapshot,
  current: PoolSnapshot,
): void {
  expect(units(current.reserves.baseReserve)).toBe(
    units(previous.reserves.baseReserve),
  );
  expect(units(current.reserves.quoteReserve)).toBe(
    units(previous.reserves.quoteReserve),
  );
  expect(units(current.lpTokenSupply)).toBe(units(previous.lpTokenSupply));
  expect(current.reserves.stateId).toBe(previous.reserves.stateId);
}

type AllocatedRequest = { allocationCids: readonly string[] };

export async function expectSuccessionRequestsCancelled(
  ctx: Context,
  trader: Trader,
  poolId: string,
  pending: {
    swap: Swap;
    deposit: DepositRequest;
    withdrawal: WithdrawalRequest;
    settlementDeadline: string;
  },
  availableBefore: ReadonlyMap<string, bigint>,
): Promise<void> {
  const { swap, deposit, withdrawal, settlementDeadline } = pending;
  const cancelled = await Promise.all([
    waitForSwap(trader, swap.swapId, "CANCELLED"),
    waitForDeposit(trader, deposit.requestId, "CANCELLED"),
    waitForWithdrawal(trader, withdrawal.requestId, "CANCELLED"),
  ]);
  for (const request of cancelled) {
    expect(request.errorCode).toBe("OPERATOR_CHANGED");
    expect(request.updateId).toBeTruthy();
  }
  expect(Date.now()).toBeLessThan(Date.parse(settlementDeadline));
  await completedOperatorChange(ctx, poolId);
  await expectSuccessionFundsReleased(
    trader,
    [swap, deposit, withdrawal],
    availableBefore,
  );
  await expectOperatorRequestsCancelled(
    ctx,
    [swap.swapId, deposit.requestId, withdrawal.requestId],
    {
      reason: "OPERATOR_CHANGED",
      visibleTo: [trader.partyId, ctx.dvv.partyId, ctx.successor.partyId],
    },
  );
}

export async function expectTransferredPool(
  ctx: Context,
  trader: Trader,
  poolId: string,
  before: SuccessionEvidence,
  offered: PoolAuthority,
): Promise<void> {
  await expectOperatorChangeCompleted(ctx, poolId, offered);
  const after = await ctx.successor.client.admin.settlements.monitoring(poolId);
  expectSuccessionPreservesPool(before.pool, after.pool);
  expect(
    (await ctx.operator.client.governance.status()).pools.map(
      (item) => item.poolId,
    ),
  ).not.toContain(poolId);
  expect(
    (await ctx.operator.client.admin.listPools())
      .map((item) => item.poolId)
      .sort(),
  ).toEqual(before.otherOperatorPoolIds);
  await expect(
    ctx.operator.client.admin.setPoolPaused(poolId, false),
  ).rejects.toThrow("HTTP 403: This account cannot perform that operation");
  await expect(
    ctx.operator.client.governance.approveAccess(poolId, trader.partyId),
  ).rejects.toThrow("HTTP 403: This account cannot perform that operation");
  expect((await trader.client.onboarding.get(trader.onboarding.id)).id).toBe(
    trader.onboarding.id,
  );
  expect(
    (await trader.client.pools.access()).find((item) => item.poolId === poolId)
      ?.hasAccess,
  ).toBe(false);
}

export async function expectSuccessorAccess(
  ctx: Context,
  trader: Trader,
  poolId: string,
): Promise<void> {
  await expectPoolAccessGrantedBy(ctx, {
    poolId,
    traderParty: trader.partyId,
    operatorParty: ctx.successor.partyId,
  });
  expect(
    (await trader.client.pools.access()).find((item) => item.poolId === poolId)
      ?.hasAccess,
  ).toBe(true);
}

export async function expectSuccessionPoolBacking(
  ctx: Context,
  poolId: string,
): Promise<void> {
  await ctx.ledger.backing(poolId);
}

export async function expectSuccessionFundsLocked(
  trader: Trader,
  requests: readonly AllocatedRequest[],
  expectedAllocationCount: number,
): Promise<void> {
  const locked = await trader.ledger.snapshot(
    trader.partyId,
    requests.flatMap((request) => request.allocationCids),
  );
  expect(locked.activeAllocationIds.size).toBe(expectedAllocationCount);
  expect([...locked.locked.values()].some((value) => value > 0n)).toBe(true);
}

export async function expectSuccessionFundsReleased(
  trader: Trader,
  requests: readonly AllocatedRequest[],
  availableBefore: ReadonlyMap<string, bigint>,
): Promise<void> {
  const released = await trader.ledger.snapshot(
    trader.partyId,
    requests.flatMap((request) => request.allocationCids),
  );
  expect(released.activeAllocationIds.size).toBe(0);
  expect([...released.locked.values()].every((value) => value === 0n)).toBe(
    true,
  );
  expect(released.available).toEqual(availableBefore);
}

export async function expectOperatorRequestsCancelled(
  ctx: Context,
  requestIds: readonly string[],
  expected: { reason: string; visibleTo: readonly string[] },
): Promise<void> {
  const rows = await ctx.database.rows<{
    id: string;
    status: string;
    error_code: string;
    update_id: string;
  }>(
    "SELECT id, status, error_code, update_id FROM requests WHERE id = ANY($1::uuid[]) ORDER BY id",
    [requestIds],
  );
  expect(rows).toHaveLength(requestIds.length);
  for (const row of rows) {
    expect(row.status).toBe("CANCELLED");
    expect(row.error_code).toBe(expected.reason);
    await ctx.ledger.transaction(row.update_id, expected.visibleTo);
  }
}

export async function expectPoolAccessGrantedBy(
  ctx: Context,
  expected: { poolId: string; traderParty: string; operatorParty: string },
): Promise<void> {
  const access = (
    await ctx.ledger.activeContracts(expected.traderParty, PoolAccess)
  ).filter(
    (event) =>
      text(event.createArgument, "poolCid") === expected.poolId &&
      text(event.createArgument, "venueOperator") === expected.operatorParty,
  );
  expect(access).toHaveLength(1);
}
