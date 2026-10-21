import type {
  PoolDetail,
  Swap,
  SwapQuote,
  TokenBalances,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Trader } from "../actions/index.js";
import type { PreparedSwap, SettledSwap } from "../actions/swaps.js";
import type { Context } from "../support/context.js";
import {
  amount,
  expectAmount,
  minus,
  plus,
  units,
} from "../support/decimal.js";
import { text } from "../support/json.js";
import { PoolState, SwapReceipt, TokenAllocation } from "../support/ledger.js";
import { balance, expectFundsRestored } from "./funds.js";
import { expectRequestRecorded } from "./requests.js";

/** Catalogue reserves can lag; price against the quote's active ledger state. */
export async function expectSwapPrice(
  ctx: Context,
  quote: SwapQuote,
  pool: PoolDetail,
  expected: { feeBps: number; outputDecimals: number },
): Promise<void> {
  const states = (
    await ctx.ledger.activeContracts(ctx.dvv.partyId, PoolState)
  ).filter(
    (event) =>
      event.contractId === quote.stateId &&
      text(event.createArgument, "poolCid") === pool.poolId,
  );
  expect(states).toHaveLength(1);
  const state = states[0]!;
  const baseReserve = text(state.createArgument, "baseReserve");
  const quoteReserve = text(state.createArgument, "quoteReserve");
  const forward = quote.direction === "BaseToQuote";
  const reserveIn = units(forward ? baseReserve : quoteReserve);
  const reserveOut = units(forward ? quoteReserve : baseReserve);
  const netInput = units(quote.amountIn) * (10_000n - BigInt(expected.feeBps));
  const output = (reserveOut * netInput) / (reserveIn * 10_000n + netInput);
  const quantum = 10n ** BigInt(10 - expected.outputDecimals);
  expectAmount(quote.expectedOut, amount((output / quantum) * quantum));
  expect(units(quote.minOut) * 10_000n).toBeGreaterThanOrEqual(
    units(quote.expectedOut) * (10_000n - BigInt(quote.slippageBps)),
  );
  expect(units(quote.minOut)).toBeLessThanOrEqual(units(quote.expectedOut));
  expect(units(quote.minOut) % quantum).toBe(0n);
  expect(quote.poolId).toBe(pool.poolId);
  expect(quote.stateId).toBe(state.contractId);
  expectAmount(pool.settings.feeBps, String(expected.feeBps));
  expect(quote.inputInstrument).toEqual(
    forward ? pool.settings.baseInstrumentId : pool.settings.quoteInstrumentId,
  );
  expect(quote.outputInstrument).toEqual(
    forward ? pool.settings.quoteInstrumentId : pool.settings.baseInstrumentId,
  );
}

export async function expectSwapFundsLocked(
  trader: Trader,
  pending: Swap,
  before: TokenBalances,
): Promise<void> {
  const locked = await trader.client.tokens.balances();
  expect(pending.allocationCids).toHaveLength(2);
  expectAmount(
    balance(locked, pending.inputInstrument),
    minus(balance(before, pending.inputInstrument), pending.amountIn),
  );
  expectAmount(
    balance(locked, pending.inputInstrument, "locked"),
    pending.amountIn,
  );
  expectAmount(
    balance(locked, pending.inputInstrument, "total"),
    balance(before, pending.inputInstrument, "total"),
  );
  await expectSwapAllocationsActive(trader, pending, 2);
}

async function expectSwapProceeds(
  trader: Trader,
  settled: Swap,
  before: TokenBalances,
): Promise<void> {
  const after = await trader.client.tokens.balances();
  expectAmount(
    balance(after, settled.inputInstrument),
    minus(balance(before, settled.inputInstrument), settled.amountIn),
  );
  expectAmount(
    balance(after, settled.outputInstrument),
    plus(balance(before, settled.outputInstrument), settled.amountOut!),
  );
  expectAmount(balance(after, settled.inputInstrument, "locked"), "0");
}

export async function expectInvalidSwapSignature(
  ctx: Context,
  { trader, prepared, before }: PreparedSwap,
): Promise<void> {
  expect(await trader.client.swaps.get(prepared.swapId)).toMatchObject({
    status: "PREPARED",
    allocationCids: [],
    updateId: null,
    settlementId: null,
  });
  const unclaimed = await ctx.database.one(
    `SELECT p.status AS preparation_status,p.signature,r.status,r.allocation_cids,r.update_id,r.settlement_id
     FROM request_preparations p JOIN requests r ON r.id=p.request_id
     WHERE p.id=$1 AND r.id=$2`,
    [prepared.preparationId, prepared.swapId],
  );
  expect(unclaimed).toMatchObject({
    preparation_status: "PREPARED",
    signature: null,
    status: "PREPARED",
    allocation_cids: [],
    update_id: null,
    settlement_id: null,
  });
  const after = await trader.client.tokens.balances();
  expectFundsRestored(
    before,
    after,
    before.balances.map((token) => token.instrument),
  );
  const ledger = await trader.ledger.snapshot(trader.partyId);
  expect([...ledger.activeAllocationIds]).toEqual([]);
  for (const token of before.balances) {
    expectAmount(balance(after, token.instrument, "total"), token.total);
    expect(ledger.available.get(token.instrument.id) ?? 0n).toBe(
      units(token.available),
    );
    expect(ledger.locked.get(token.instrument.id) ?? 0n).toBe(0n);
  }
  expect(
    await trader.ledger.activeContracts(trader.partyId, SwapReceipt),
  ).toHaveLength(0);
}

async function expectSwapAllocationsActive(
  trader: Trader,
  swap: Swap,
  count: number,
): Promise<void> {
  const allocations = await trader.ledger.activeContracts(
    trader.partyId,
    TokenAllocation,
  );
  expect(allocations).toHaveLength(count);
  expect(new Set(allocations.map((event) => event.contractId))).toEqual(
    new Set(count === 0 ? [] : swap.allocationCids),
  );
}

export async function expectSwapSettlement(
  ctx: Context,
  swap: PreparedSwap,
  pending: Swap,
  { settled, settlement }: SettledSwap,
): Promise<void> {
  const { trader } = swap;
  expectAmount(settled.amountOut!, swap.quote.expectedOut);
  expect(settled.settlementId).toBe(settlement.settlementId);
  expect(settled.updateId).toBe(settlement.updateId);
  expect(units(settled.amountOut!)).toBeGreaterThanOrEqual(
    units(settled.minOut),
  );
  expect(
    await ctx.database.one(
      "SELECT status,settlement_id,update_id,amount_out FROM requests WHERE id=$1",
      [settled.swapId],
    ),
  ).toMatchObject({
    status: "SETTLED",
    settlement_id: settlement.settlementId,
    update_id: settlement.updateId,
    amount_out: settled.amountOut,
  });
  expect(
    await ctx.ledger.transaction(settlement.updateId!, [
      ctx.dvv.partyId,
      settled.trader,
    ]),
  ).toMatchObject({ updateId: settlement.updateId });
  await expectSwapAllocationsActive(trader, pending, 0);
  expect(
    (await trader.ledger.activeContracts(trader.partyId, SwapReceipt)).filter(
      (event) =>
        text(event.createArgument, "terms", "requestId") === settled.swapId,
    ),
  ).toHaveLength(1);
  await ctx.ledger.backing(pending.poolId);
  await expectSwapProceeds(trader, settled, swap.before);
}

export async function expectSwapReplay(
  ctx: Context,
  swap: PreparedSwap,
  pending: Swap,
  repeated: Swap,
): Promise<void> {
  expect(repeated).toMatchObject({
    swapId: pending.swapId,
    status: "READY",
    updateId: pending.updateId,
    allocationCids: pending.allocationCids,
  });
  expect(
    (
      await ctx.database.one(
        "SELECT count(*)::int AS count FROM requests WHERE quote_id=$1",
        [swap.quote.quoteId],
      )
    ).count,
  ).toBe(1);
  await expectRequestRecorded(ctx, swap.trader, pending);
  await expectSwapFundsLocked(swap.trader, pending, swap.before);
}

export async function expectSwapRecovered(
  ctx: Context,
  trader: Trader,
  withdrawn: Swap,
  before: TokenBalances,
): Promise<void> {
  expect(withdrawn.settlementId).toBeNull();
  expect(withdrawn.amountOut).toBeNull();
  expect(withdrawn.canWithdraw).toBe(false);
  expectFundsRestored(before, await trader.client.tokens.balances(), [
    withdrawn.inputInstrument,
    withdrawn.outputInstrument,
  ]);
  await expectRequestRecorded(ctx, trader, withdrawn);
  await ctx.ledger.backing(withdrawn.poolId);
}
