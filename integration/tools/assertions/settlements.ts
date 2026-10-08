import { setTimeout as delay } from "node:timers/promises";
import type {
  DepositRequest,
  PoolDetail,
  Settlement,
  SettlementMonitoring,
  SettlementRequestRef,
  Swap,
  TokenBalances,
  WithdrawalRequest,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Trader } from "../actions/index.js";
import {
  waitForDeposit,
  waitForSwap,
  waitForWithdrawal,
} from "../actions/index.js";
import type { Context } from "../support/context.js";
import {
  expectAmount,
  invariantUnits,
  minus,
  plus,
  units,
} from "../support/decimal.js";
import { balance, expectFundsRestored, position } from "./funds.js";
import { expectLiquidityFill, expectLiquidityPosition } from "./liquidity.js";
import { expectRequestRecorded } from "./requests.js";
import { text } from "../support/json.js";
import {
  archivedContractIds,
  createdEvents,
  LiquidityReceipt,
  PoolState,
  sameTemplate,
  SwapReceipt,
  type Transaction,
} from "../support/ledger.js";

function expectBatchRequests(
  batch: Settlement,
  requests: readonly SettlementRequestRef[],
  trigger: Settlement["trigger"] = "MANUAL",
): void {
  expect(batch.status).toBe("CONFIRMED");
  expect(batch.trigger).toBe(trigger);
  expect(batch.requests).toEqual(requests);
}

function expectArchivedInputs(
  tx: Transaction,
  stateId: string,
  allocations: readonly string[],
): void {
  const archived = archivedContractIds(tx);
  expect(archived.has(stateId)).toBe(true);
  for (const cid of allocations) expect(archived.has(cid)).toBe(true);
}

export async function expectSwapBatch(
  ctx: Context,
  poolId: string,
  trader: Trader,
  batch: Settlement,
  requests: readonly Swap[],
  trigger: Settlement["trigger"] = "MANUAL",
): Promise<void> {
  expectBatchRequests(
    batch,
    requests.map((request) => ({ type: "swap", requestId: request.swapId })),
    trigger,
  );
  let base = units(batch.before!.baseReserve);
  let quote = units(batch.before!.quoteReserve);
  for (const request of requests) {
    const done =
      request.status === "SETTLED"
        ? request
        : await waitForSwap(trader, request.swapId, "SETTLED");
    expect(done.updateId).toBe(batch.updateId);
    expect(done.settlementId).toBe(batch.settlementId);
    expect(units(done.amountOut!)).toBeGreaterThanOrEqual(units(done.minOut));
    base += units(done.amountIn);
    quote -= units(done.amountOut!);
  }
  expect(units(batch.after!.baseReserve)).toBe(base);
  expect(units(batch.after!.quoteReserve)).toBe(quote);
  const invariantBefore = invariantUnits(batch.before!.invariant);
  const invariantAfter = invariantUnits(batch.after!.invariant);
  expect(invariantBefore).toBe(
    units(batch.before!.baseReserve) * units(batch.before!.quoteReserve),
  );
  expect(invariantAfter).toBe(
    units(batch.after!.baseReserve) * units(batch.after!.quoteReserve),
  );
  expect(invariantAfter).toBeGreaterThanOrEqual(invariantBefore);
  const tx = await ctx.ledger.transaction(batch.updateId!, [
    ctx.dvv.partyId,
    trader.partyId,
  ]);
  expect(tx.updateId).toBe(batch.updateId);
  const created = createdEvents(tx);
  expect(
    created.filter((event) => sameTemplate(event.templateId, PoolState)),
  ).toHaveLength(1);
  expect(
    created
      .filter((event) => sameTemplate(event.templateId, SwapReceipt))
      .map((event) => text(event.createArgument, "terms", "requestId"))
      .sort(),
  ).toEqual(requests.map((request) => request.swapId).sort());
  expectArchivedInputs(
    tx,
    batch.before!.stateId,
    requests.flatMap((request) => [...request.allocationCids]),
  );
  const receipts = (
    await ctx.ledger.activeContracts(trader.partyId, SwapReceipt)
  ).filter(
    (event) => text(event.createArgument, "batchId") === batch.settlementId,
  );
  expect(
    receipts
      .map((event) => text(event.createArgument, "terms", "requestId"))
      .sort(),
  ).toEqual(requests.map((request) => request.swapId).sort());
  const states = (
    await ctx.ledger.activeContracts(ctx.dvv.partyId, PoolState)
  ).filter((event) => text(event.createArgument, "poolCid") === poolId);
  expect(states).toHaveLength(1);
  expect(states[0]!.contractId).toBe(batch.after!.stateId);
  expect(
    await ctx.database.one(
      "SELECT status,trigger,update_id,requests,reserves_after FROM settlement_batches WHERE id=$1",
      [batch.settlementId],
    ),
  ).toMatchObject({
    status: "CONFIRMED",
    trigger,
    update_id: batch.updateId,
    requests: batch.requests,
    reserves_after: batch.after,
  });
  const rows = await ctx.database.rows(
    "SELECT status,settlement_id,update_id FROM requests WHERE id=ANY($1::uuid[])",
    [requests.map((request) => request.swapId)],
  );
  expect(rows).toHaveLength(requests.length);
  for (const row of rows)
    expect(row).toMatchObject({
      status: "SETTLED",
      settlement_id: batch.settlementId,
      update_id: batch.updateId,
    });
  await ctx.ledger.backing(poolId);
}

export async function expectLiquidityBatch(
  ctx: Context,
  poolId: string,
  readers: readonly string[],
  batch: Settlement,
  requests: readonly (DepositRequest | WithdrawalRequest)[],
): Promise<void> {
  const type = requests[0]!.kind === "DEPOSIT" ? "deposit" : "withdraw";
  expectBatchRequests(
    batch,
    requests.map((request) => ({ type, requestId: request.requestId })),
  );
  for (const request of requests) {
    expect(request.status).toBe("SETTLED");
    expect(request.settlementId).toBe(batch.settlementId);
    expect(request.updateId).toBe(batch.updateId);
  }
  expect(batch.fills).toEqual(
    requests.map((request) => ({
      type,
      requestId: request.requestId,
      ...request.result,
    })),
  );
  expect(
    await ctx.database.one(
      "SELECT status,trigger,requests,fills,update_id FROM settlement_batches WHERE id=$1",
      [batch.settlementId],
    ),
  ).toMatchObject({
    status: "CONFIRMED",
    trigger: "MANUAL",
    requests: batch.requests,
    fills: batch.fills,
    update_id: batch.updateId,
  });
  const tx = await ctx.ledger.transaction(batch.updateId!, readers);
  const created = createdEvents(tx);
  const receipts = created.filter((event) =>
    sameTemplate(event.templateId, LiquidityReceipt),
  );
  expect(
    receipts.map((event) => text(event.createArgument, "requestId")),
  ).toEqual(requests.map((request) => request.requestId));
  expect(
    receipts.map((event) => text(event.createArgument, "outcome", "tag")),
  ).toEqual(
    requests.map(() =>
      type === "deposit" ? "LiquidityDeposited" : "LiquidityWithdrawn",
    ),
  );
  const states = created.filter((event) =>
    sameTemplate(event.templateId, PoolState),
  );
  expect(states).toHaveLength(1);
  expect(states[0]!.contractId).toBe(batch.after!.stateId);
  expectArchivedInputs(
    tx,
    batch.before!.stateId,
    requests.flatMap((request) => [...request.allocationCids]),
  );
  await ctx.ledger.backing(poolId);
}

export async function expectRejectedBatchPersisted(
  ctx: Context,
  rejected: Settlement,
  errorCode: string,
): Promise<void> {
  expect(
    await ctx.database.one(
      "SELECT status,error_code,update_id FROM settlement_batches WHERE id=$1",
      [rejected.settlementId],
    ),
  ).toEqual({ status: "REJECTED", error_code: errorCode, update_id: null });
}

export async function expectBlockedDepositDeferred(
  ctx: Context,
  requestId: string,
  errorCode: string,
): Promise<void> {
  expect(
    await ctx.database.one(
      "SELECT status,error_code,deferred_at IS NOT NULL AS deferred FROM requests WHERE id=$1",
      [requestId],
    ),
  ).toEqual({ status: "BLOCKED", error_code: errorCode, deferred: true });
}

export async function expectDepositRequeuePersisted(
  ctx: Context,
  request: DepositRequest,
  afterSequence: number,
): Promise<void> {
  const returned = await ctx.database.one(
    "SELECT status,error_code,deferred_at,arrival_sequence,terms FROM requests WHERE id=$1",
    [request.requestId],
  );
  expect(returned).toMatchObject({
    status: "READY",
    error_code: null,
    deferred_at: null,
    terms: request.terms,
  });
  expect(Number(returned.arrival_sequence)).toBeGreaterThan(afterSequence);
}

export async function expectDepositConservation(
  trader: Trader,
  poolId: string,
  completed: DepositRequest,
  expected: { base: string; quote: string },
): Promise<void> {
  expectAmount(
    plus(completed.result!.actualBaseIn, completed.result!.actualBaseRefund),
    expected.base,
  );
  expectAmount(
    plus(completed.result!.actualQuoteIn, completed.result!.actualQuoteRefund),
    expected.quote,
  );
  expectAmount(
    (await position(trader, poolId)).availableLp,
    completed.result!.actualLpOut,
  );
}

export function expectRequestCancelledBeforeDeadline(
  request: DepositRequest | WithdrawalRequest | Swap,
  errorCode: "SLIPPAGE_EXCEEDED",
): void {
  expect(request.errorCode).toBe(errorCode);
  expect(request.settlementId).toBeNull();
  const deadline =
    "settlementDeadline" in request
      ? request.settlementDeadline
      : request.terms.settlementDeadline;
  expect(new Date(request.updatedAt).getTime()).toBeLessThan(
    new Date(deadline).getTime(),
  );
}

export async function expectCancellationFinished(
  ctx: Context,
  requestId: string,
): Promise<void> {
  const intent = await ctx.database.one<{ cancellation: unknown }>(
    "SELECT cancellation FROM requests WHERE id=$1",
    [requestId],
  );
  expect(intent.cancellation).toBeNull();
}

async function expectExactLiquidityDeposit(
  ctx: Context,
  trader: Trader,
  poolId: string,
  request: DepositRequest,
  expected: { base: string; quote: string; lp: string; availableLp?: string },
): Promise<void> {
  const { base, quote, lp } = expected;
  expectLiquidityFill(request, {
    actualBaseIn: base,
    actualQuoteIn: quote,
    actualBaseRefund: "0",
    actualQuoteRefund: "0",
    actualLpOut: lp,
  });
  await expectLiquidityPosition(trader, poolId, {
    availableLp: expected.availableLp ?? lp,
  });
  await expectRequestRecorded(ctx, trader, request);
}

export async function expectLiquidityWithdrawal(
  ctx: Context,
  trader: Trader,
  poolId: string,
  request: WithdrawalRequest,
  expected: { burned: string; base: string; quote: string; remaining: string },
): Promise<void> {
  const { burned, base, quote, remaining } = expected;
  expectLiquidityFill(request, {
    actualLpBurned: burned,
    actualBaseOut: base,
    actualQuoteOut: quote,
  });
  await expectLiquidityPosition(trader, poolId, {
    availableLp: remaining,
    allocatedLp: "0",
  });
  await expectRequestRecorded(ctx, trader, request);
}

export async function expectReadySwapQueue(
  ctx: Context,
  poolId: string,
  requests: readonly Swap[],
): Promise<void> {
  expect(requests.map((request) => request.arrivalSequence)).toEqual(
    [...requests]
      .sort((a, b) => a.arrivalSequence! - b.arrivalSequence!)
      .map((request) => request.arrivalSequence),
  );
  const queued = await ctx.operator.client.admin.settlements.requests(
    poolId,
    "READY",
  );
  expect(
    queued.map((entry) =>
      entry.type === "swap" ? entry.request.swapId : entry.request.requestId,
    ),
  ).toEqual(requests.map((request) => request.swapId));
}

export async function expectSwapWaitingForBatch(
  trader: Trader,
  swapId: string,
  durationMs: number,
): Promise<void> {
  const waitingUntil = Date.now() + durationMs;
  do {
    expect((await trader.client.swaps.get(swapId)).status).toBe("READY");
    await delay(400);
  } while (Date.now() < waitingUntil);
}

/** Capture each trader's funds and LP before an independent liquidity batch. */
export async function captureLiquidityBatchState(
  ctx: Context,
  poolId: string,
  traders: readonly Trader[],
) {
  const [monitoring, accounts] = await Promise.all([
    ctx.operator.client.admin.settlements.monitoring(poolId),
    Promise.all(
      traders.map(async (trader) => {
        const [lp, balances] = await Promise.all([
          position(trader, poolId),
          trader.client.tokens.balances(),
        ]);
        return { lp, balances };
      }),
    ),
  ]);
  return { pool: monitoring.pool, accounts };
}

/** Compare explicit reserve, supply and trader balance deltas after a batch. */
export async function expectLiquidityBatchChanges(
  ctx: Context,
  pool: PoolDetail,
  traders: readonly Trader[],
  before: Awaited<ReturnType<typeof captureLiquidityBatchState>>,
  expected: {
    kind: "deposit" | "withdraw";
    reserves: { base: string; quote: string };
    lpSupply: string;
    balances: readonly { base: string; quote: string }[];
  },
): Promise<void> {
  expect(expected.balances).toHaveLength(traders.length);
  const [monitoring, balances] = await Promise.all([
    ctx.operator.client.admin.settlements.monitoring(pool.poolId),
    Promise.all(traders.map((trader) => trader.client.tokens.balances())),
  ]);
  const reserveChange = expected.kind === "deposit" ? plus : minus;
  const balanceChange = expected.kind === "deposit" ? minus : plus;
  expectAmount(
    monitoring.pool.reserves.baseReserve,
    reserveChange(before.pool.reserves.baseReserve, expected.reserves.base),
  );
  expectAmount(
    monitoring.pool.reserves.quoteReserve,
    reserveChange(before.pool.reserves.quoteReserve, expected.reserves.quote),
  );
  expectAmount(
    monitoring.pool.lpTokenSupply,
    reserveChange(before.pool.lpTokenSupply, expected.lpSupply),
  );
  for (const [index, current] of balances.entries()) {
    const previous = before.accounts[index]!.balances;
    const delta = expected.balances[index]!;
    expectAmount(
      balance(current, pool.settings.baseInstrumentId),
      balanceChange(
        balance(previous, pool.settings.baseInstrumentId),
        delta.base,
      ),
    );
    expectAmount(
      balance(current, pool.settings.quoteInstrumentId),
      balanceChange(
        balance(previous, pool.settings.quoteInstrumentId),
        delta.quote,
      ),
    );
  }
  expect(
    await ctx.operator.client.admin.settlements.requests(pool.poolId, "active"),
  ).toEqual([]);
}

/** A rejected batch changes neither the signed requests nor the pool reserves. */
async function expectRejectedDepositBatch(
  ctx: Context,
  trader: Trader,
  proof: {
    poolId: string;
    batch: Settlement;
    selectionRequests: readonly SettlementRequestRef[];
    requests: readonly [DepositRequest, DepositRequest];
    beforeReserves: SettlementMonitoring["pool"]["reserves"];
  },
): Promise<void> {
  const {
    poolId,
    batch,
    selectionRequests,
    requests: [first, second],
    beforeReserves,
  } = proof;
  expect(batch).toMatchObject({
    requests: selectionRequests,
    errorCode: "RATIO_LIMIT",
    updateId: null,
    after: null,
    fills: [],
  });
  await expectRejectedBatchPersisted(ctx, batch, "RATIO_LIMIT");
  const blocked = await waitForDeposit(trader, first.requestId, "BLOCKED");
  expect(blocked.errorCode).toBe("RATIO_LIMIT");
  await expectRequestRecorded(ctx, trader, blocked);
  await expectRequestRecorded(
    ctx,
    trader,
    await waitForDeposit(trader, second.requestId, "READY"),
  );
  expect(
    (await ctx.operator.client.admin.settlements.monitoring(poolId)).pool
      .reserves,
  ).toEqual(beforeReserves);
}

function expectArrivalOrder(
  requests: readonly { arrivalSequence: number | null }[],
): void {
  for (let index = 1; index < requests.length; index++)
    expect(requests[index - 1]!.arrivalSequence).toBeLessThan(
      requests[index]!.arrivalSequence!,
    );
}

/** Prove each deposit fill, minted LP, receipts and exact batch fund movements. */
export async function expectDepositBatchResult(
  ctx: Context,
  pool: PoolDetail,
  before: Awaited<ReturnType<typeof captureLiquidityBatchState>>,
  batch: Settlement,
  expected: readonly {
    trader: Trader;
    request: DepositRequest;
    base: string;
    quote: string;
    lp: string;
  }[],
): Promise<void> {
  expectArrivalOrder(expected.map((entry) => entry.request));
  const traders = expected.map((entry) => entry.trader);
  const settled = await Promise.all(
    expected.map(({ trader, request }) =>
      waitForDeposit(trader, request.requestId, "SETTLED"),
    ),
  );
  await expectLiquidityBatch(
    ctx,
    pool.poolId,
    [ctx.dvv.partyId, ...traders.map((trader) => trader.partyId)],
    batch,
    settled,
  );
  for (const [index, entry] of expected.entries()) {
    await expectExactLiquidityDeposit(
      ctx,
      entry.trader,
      pool.poolId,
      settled[index]!,
      {
        base: entry.base,
        quote: entry.quote,
        lp: entry.lp,
        availableLp: plus(before.accounts[index]!.lp.availableLp, entry.lp),
      },
    );
  }
  await expectLiquidityBatchChanges(ctx, pool, traders, before, {
    kind: "deposit",
    reserves: {
      base: expected.reduce((total, entry) => plus(total, entry.base), "0"),
      quote: expected.reduce((total, entry) => plus(total, entry.quote), "0"),
    },
    lpSupply: expected.reduce((total, entry) => plus(total, entry.lp), "0"),
    balances: expected.map(({ base, quote }) => ({ base, quote })),
  });
}

/** Prove each withdrawal payout, burned LP, receipts and exact batch fund movements. */
export async function expectWithdrawalBatchResult(
  ctx: Context,
  pool: PoolDetail,
  before: Awaited<ReturnType<typeof captureLiquidityBatchState>>,
  batch: Settlement,
  expected: readonly {
    trader: Trader;
    request: WithdrawalRequest;
    burned: string;
    base: string;
    quote: string;
  }[],
): Promise<void> {
  expectArrivalOrder(expected.map((entry) => entry.request));
  const traders = expected.map((entry) => entry.trader);
  const settled = await Promise.all(
    expected.map(({ trader, request }) =>
      waitForWithdrawal(trader, request.requestId, "SETTLED"),
    ),
  );
  await expectLiquidityBatch(
    ctx,
    pool.poolId,
    [ctx.dvv.partyId, ...traders.map((trader) => trader.partyId)],
    batch,
    settled,
  );
  for (const [index, entry] of expected.entries()) {
    await expectLiquidityWithdrawal(
      ctx,
      entry.trader,
      pool.poolId,
      settled[index]!,
      {
        burned: entry.burned,
        base: entry.base,
        quote: entry.quote,
        remaining: minus(before.accounts[index]!.lp.availableLp, entry.burned),
      },
    );
  }
  await expectLiquidityBatchChanges(ctx, pool, traders, before, {
    kind: "withdraw",
    reserves: {
      base: expected.reduce((total, entry) => plus(total, entry.base), "0"),
      quote: expected.reduce((total, entry) => plus(total, entry.quote), "0"),
    },
    lpSupply: expected.reduce((total, entry) => plus(total, entry.burned), "0"),
    balances: expected.map(({ base, quote }) => ({ base, quote })),
  });
}

export async function expectBlockedDepositQueue(
  ctx: Context,
  poolId: string,
  provider: Trader,
  trader: Trader,
  queue: {
    first: DepositRequest;
    second: DepositRequest;
    settledSwap: Swap;
    rejected: Settlement;
    beforeReserves: SettlementMonitoring["pool"]["reserves"];
  },
): Promise<void> {
  expectAmount(queue.first.terms.minRatio, "25");
  expectAmount(queue.first.terms.maxRatio, "25");
  await expectRequestRecorded(ctx, provider, queue.settledSwap);
  await expectRejectedDepositBatch(ctx, trader, {
    poolId,
    batch: queue.rejected,
    selectionRequests: [queue.first, queue.second].map((request) => ({
      type: "deposit",
      requestId: request.requestId,
    })),
    requests: [queue.first, queue.second],
    beforeReserves: queue.beforeReserves,
  });
}

export async function expectDepositDeferred(
  ctx: Context,
  trader: Trader,
  request: DepositRequest,
): Promise<void> {
  await expectBlockedDepositDeferred(ctx, request.requestId, "RATIO_LIMIT");
  const blocked = await waitForDeposit(trader, request.requestId, "BLOCKED");
  expect(blocked.allocationCids).toEqual(request.allocationCids);
  await expectRequestRecorded(ctx, trader, blocked);
}

export async function expectDepositAdvanced(
  ctx: Context,
  trader: Trader,
  poolId: string,
  batch: Settlement,
  request: DepositRequest,
  expected: { base: string; quote: string },
): Promise<void> {
  const completed = await waitForDeposit(trader, request.requestId, "SETTLED");
  expect(batch.requests).toEqual([
    { type: "deposit", requestId: request.requestId },
  ]);
  expect(batch.fills).toEqual([
    { type: "deposit", requestId: request.requestId, ...completed.result! },
  ]);
  await expectDepositConservation(trader, poolId, completed, expected);
  await expectRequestRecorded(ctx, trader, completed);
}

export async function expectDepositRequeued(
  ctx: Context,
  trader: Trader,
  poolId: string,
  request: DepositRequest,
  successor: DepositRequest,
): Promise<void> {
  await expectDepositRequeuePersisted(ctx, request, successor.arrivalSequence!);
  const requeued = await waitForDeposit(trader, request.requestId, "READY");
  expect(requeued.allocationCids).toEqual(request.allocationCids);
  await expectRequestRecorded(ctx, trader, requeued);
  const preview = await ctx.operator.client.admin.settlements.preview(
    poolId,
    "deposit",
  );
  expect(preview.selection.requests).toEqual([
    { type: "deposit", requestId: request.requestId },
  ]);
  expect(preview.executable).toBe(false);
  expect(preview.steps[0]).toMatchObject({
    status: "BLOCKED",
    errorCode: "RATIO_LIMIT",
  });
  await ctx.ledger.backing(poolId);
}

export async function expectSwapInputApplied(
  ctx: Context,
  trader: Trader,
  batch: Settlement,
  request: Swap,
  expected: { baseReserveBefore: string },
): Promise<void> {
  expect(batch.requests).toEqual([{ type: "swap", requestId: request.swapId }]);
  expectAmount(batch.before!.baseReserve, expected.baseReserveBefore);
  expectAmount(
    batch.after!.baseReserve,
    plus(expected.baseReserveBefore, request.amountIn),
  );
  const settled = await waitForSwap(trader, request.swapId, "SETTLED");
  expect(settled.settlementId).toBe(batch.settlementId);
  expect(settled.updateId).toBe(batch.updateId);
  await expectRequestRecorded(ctx, trader, settled);
}

export async function expectSlippageRefund(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  request: Swap,
  before: TokenBalances,
): Promise<void> {
  expectAmount(request.minOut, request.expectedOut);
  const cancelled = await waitForSwap(trader, request.swapId, "CANCELLED");
  expectRequestCancelledBeforeDeadline(cancelled, "SLIPPAGE_EXCEEDED");
  expect(cancelled.amountOut).toBeNull();
  const after = await trader.client.tokens.balances();
  expectFundsRestored(before, after, [
    pool.settings.baseInstrumentId,
    pool.settings.quoteInstrumentId,
  ]);
  await expectCancellationFinished(ctx, request.swapId);
  await expectRequestRecorded(ctx, trader, cancelled);
  await ctx.ledger.backing(pool.poolId);
}
