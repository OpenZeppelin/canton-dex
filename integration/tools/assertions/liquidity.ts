import type {
  DepositQuote,
  DepositRequest,
  DepositResult,
  LiquidityRequest,
  LpPosition,
  PoolDetail,
  WithdrawalRequest,
  WithdrawalResult,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Trader } from "../actions/index.js";
import type {
  LiquidityState,
  SettledDeposit,
  SettledWithdrawal,
} from "../actions/liquidity.js";
import { liquidityState } from "../actions/liquidity.js";
import type { Context } from "../support/context.js";
import {
  amount,
  expectAmount,
  minus,
  plus,
  units,
} from "../support/decimal.js";
import { INITIAL_LIQUIDITY } from "../support/liquidity-fixtures.js";
import { balance, position } from "./funds.js";
import { expectRequestRecorded } from "./requests.js";

export function expectLiquidityFill(
  request: DepositRequest,
  expected: DepositResult,
): DepositResult;
export function expectLiquidityFill(
  request: WithdrawalRequest,
  expected: WithdrawalResult,
): WithdrawalResult;
export function expectLiquidityFill(
  request: LiquidityRequest,
  expected: DepositResult | WithdrawalResult,
): DepositResult | WithdrawalResult {
  expect(request.result).not.toBeNull();
  if (request.kind === "DEPOSIT") {
    const result = request.result!;
    const fill = expected as DepositResult;
    expectAmount(result.actualBaseIn, fill.actualBaseIn);
    expectAmount(result.actualQuoteIn, fill.actualQuoteIn);
    expectAmount(result.actualBaseRefund, fill.actualBaseRefund);
    expectAmount(result.actualQuoteRefund, fill.actualQuoteRefund);
    expectAmount(result.actualLpOut, fill.actualLpOut);
    return result;
  }
  const result = request.result!;
  const fill = expected as WithdrawalResult;
  expectAmount(result.actualLpBurned, fill.actualLpBurned);
  expectAmount(result.actualBaseOut, fill.actualBaseOut);
  expectAmount(result.actualQuoteOut, fill.actualQuoteOut);
  return result;
}

type PositionAmounts = Pick<
  LpPosition,
  | "availableLp"
  | "allocatedLp"
  | "totalLp"
  | "lpTokenSupply"
  | "share"
  | "baseValue"
  | "quoteValue"
>;

/** Read once and compare only the explicitly expected position amounts. */
export async function expectLiquidityPosition(
  trader: Trader,
  poolId: string,
  expected: Partial<PositionAmounts>,
): Promise<LpPosition> {
  const actual = await position(trader, poolId);
  for (const field of Object.keys(expected) as (keyof PositionAmounts)[])
    expectAmount(actual[field], expected[field]!);
  return actual;
}

export async function expectInitialLiquidity(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  deposit: {
    quote: DepositQuote;
    before: LiquidityState;
    funded: SettledDeposit;
  },
  expected: {
    baseIn: string;
    quoteIn: string;
    lpOut: string;
    permanentLp: string;
  },
): Promise<void> {
  const { quote, before, funded } = deposit;
  expect(quote.mode).toBe("INITIAL");
  expectAmount(quote.initialMinimumLp!, expected.permanentLp);
  expectAmount(quote.expectedLpOut, expected.lpOut);
  const result = expectLiquidityFill(funded.request, {
    actualBaseIn: expected.baseIn,
    actualQuoteIn: expected.quoteIn,
    actualBaseRefund: "0",
    actualQuoteRefund: "0",
    actualLpOut: expected.lpOut,
  });
  expect(funded.settlement.fills).toEqual([
    { type: "deposit", requestId: funded.request.requestId, ...result },
  ]);
  const after = await liquidityState(ctx, pool, trader);
  expectAmount(
    balance(after.balances, pool.settings.baseInstrumentId),
    minus(
      balance(before.balances, pool.settings.baseInstrumentId),
      expected.baseIn,
    ),
  );
  expectAmount(
    balance(after.balances, pool.settings.quoteInstrumentId),
    minus(
      balance(before.balances, pool.settings.quoteInstrumentId),
      expected.quoteIn,
    ),
  );
  await expectLiquidityPosition(trader, pool.poolId, {
    availableLp: expected.lpOut,
  });
  expectAmount(
    after.pool.lpTokenSupply,
    plus(expected.lpOut, expected.permanentLp),
  );
  expectAmount(after.pool.reserves.baseReserve, expected.baseIn);
  expectAmount(after.pool.reserves.quoteReserve, expected.quoteIn);
  await expectRequestRecorded(ctx, trader, funded.request);
  await ctx.ledger.backing(pool.poolId);
}

export async function expectDepositAllocated(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  pending: DepositRequest,
  amounts: { maxBaseAmount: string; maxQuoteAmount: string },
): Promise<void> {
  expect(pending.allocationCids).toHaveLength(3);
  const locked = await trader.client.tokens.balances();
  expectAmount(
    balance(locked, pool.settings.baseInstrumentId, "locked"),
    amounts.maxBaseAmount,
  );
  expectAmount(
    balance(locked, pool.settings.quoteInstrumentId, "locked"),
    amounts.maxQuoteAmount,
  );
  await expectRequestRecorded(ctx, trader, pending);
}

export async function expectProportionalLiquidity(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  before: LiquidityState,
  deposited: SettledDeposit,
  expected: {
    baseIn: string;
    quoteIn: string;
    quoteRefund: string;
    lpOut: string;
  },
): Promise<void> {
  expect(deposited.request.terms.mode).toBe("PROPORTIONAL");
  expect(deposited.request.terms.initialMinimumLp).toBeNull();
  const result = expectLiquidityFill(deposited.request, {
    actualBaseIn: expected.baseIn,
    actualQuoteIn: expected.quoteIn,
    actualBaseRefund: "0",
    actualQuoteRefund: expected.quoteRefund,
    actualLpOut: expected.lpOut,
  });
  expectAmount(deposited.request.terms.maxBaseAmount, expected.baseIn);
  expectAmount(
    deposited.request.terms.maxQuoteAmount,
    plus(expected.quoteIn, expected.quoteRefund),
  );
  expectAmount(
    plus(result.actualBaseIn, result.actualBaseRefund),
    deposited.request.terms.maxBaseAmount,
  );
  expectAmount(
    plus(result.actualQuoteIn, result.actualQuoteRefund),
    deposited.request.terms.maxQuoteAmount,
  );
  expect(deposited.settlement.fills).toEqual([
    { type: "deposit", requestId: deposited.request.requestId, ...result },
  ]);
  const after = await liquidityState(ctx, pool, trader);
  expectAmount(
    balance(after.balances, pool.settings.baseInstrumentId),
    minus(
      balance(before.balances, pool.settings.baseInstrumentId),
      expected.baseIn,
    ),
  );
  expectAmount(
    balance(after.balances, pool.settings.quoteInstrumentId),
    minus(
      balance(before.balances, pool.settings.quoteInstrumentId),
      expected.quoteIn,
    ),
  );
  expectAmount(
    balance(after.balances, pool.settings.baseInstrumentId, "locked"),
    "0",
  );
  expectAmount(
    balance(after.balances, pool.settings.quoteInstrumentId, "locked"),
    "0",
  );
  await expectLiquidityPosition(trader, pool.poolId, {
    availableLp: expected.lpOut,
    allocatedLp: "0",
    totalLp: expected.lpOut,
    lpTokenSupply: after.pool.lpTokenSupply,
    share: amount(
      (units(expected.lpOut) * 10n ** 10n) / units(after.pool.lpTokenSupply),
    ),
    baseValue: expected.baseIn,
    quoteValue: expected.quoteIn,
  });
  expectAmount(
    after.pool.reserves.baseReserve,
    plus(before.pool.reserves.baseReserve, expected.baseIn),
  );
  expectAmount(
    after.pool.reserves.quoteReserve,
    plus(before.pool.reserves.quoteReserve, expected.quoteIn),
  );
  expectAmount(
    after.pool.lpTokenSupply,
    plus(before.pool.lpTokenSupply, expected.lpOut),
  );
  await expectRequestRecorded(ctx, trader, deposited.request);
  await ctx.ledger.backing(pool.poolId);
}

export async function expectWithdrawalAllocated(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  pending: WithdrawalRequest,
  lpAmount: string,
): Promise<void> {
  await expectLiquidityPosition(trader, pool.poolId, {
    allocatedLp: lpAmount,
  });
  await expectRequestRecorded(ctx, trader, pending);
}

export async function expectWithdrawalPaid(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
  before: LiquidityState,
  withdrawn: SettledWithdrawal,
  expected: { lpBurned: string; baseOut: string; quoteOut: string },
): Promise<void> {
  const result = expectLiquidityFill(withdrawn.request, {
    actualLpBurned: expected.lpBurned,
    actualBaseOut: expected.baseOut,
    actualQuoteOut: expected.quoteOut,
  });
  expectAmount(withdrawn.request.terms.expectedBaseOut, expected.baseOut);
  expectAmount(withdrawn.request.terms.expectedQuoteOut, expected.quoteOut);
  expect(withdrawn.settlement.fills).toEqual([
    { type: "withdraw", requestId: withdrawn.request.requestId, ...result },
  ]);
  const after = await liquidityState(ctx, pool, trader);
  expectAmount(
    balance(after.balances, pool.settings.baseInstrumentId),
    plus(
      balance(before.balances, pool.settings.baseInstrumentId),
      expected.baseOut,
    ),
  );
  expectAmount(
    balance(after.balances, pool.settings.quoteInstrumentId),
    plus(
      balance(before.balances, pool.settings.quoteInstrumentId),
      expected.quoteOut,
    ),
  );
  await expectLiquidityPosition(trader, pool.poolId, {
    availableLp: minus(INITIAL_LIQUIDITY.mintedLp, expected.lpBurned),
    allocatedLp: "0",
  });
  expectAmount(
    after.pool.reserves.baseReserve,
    minus(before.pool.reserves.baseReserve, expected.baseOut),
  );
  expectAmount(
    after.pool.reserves.quoteReserve,
    minus(before.pool.reserves.quoteReserve, expected.quoteOut),
  );
  expectAmount(
    after.pool.lpTokenSupply,
    minus(before.pool.lpTokenSupply, expected.lpBurned),
  );
  await expectRequestRecorded(ctx, trader, withdrawn.request);
  await ctx.ledger.backing(pool.poolId);
}
