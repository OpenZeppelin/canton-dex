import type {
  DepositPreparation,
  DepositRequest,
  InstrumentId,
  PoolDetail,
  RecoveryEffect,
  WithdrawalPreparation,
  WithdrawalRequest,
} from "@canton-dex/client";
import { expect } from "vitest";
import type {
  DepositRecovery,
  WithdrawalRecovery,
} from "../actions/liquidity.js";
import type { Context } from "../support/context.js";
import { expectAmount } from "../support/decimal.js";
import {
  INITIAL_LIQUIDITY,
  WITHDRAWAL_LIQUIDITY,
} from "../support/liquidity-fixtures.js";
import { balance, expectFundsRestored } from "./funds.js";
import { expectLiquidityPosition } from "./liquidity.js";
import { expectRequestRecorded } from "./requests.js";

interface RecoveryEffects {
  returnedFunds: readonly { instrument: InstrumentId; amount: string }[];
  releasedPermissions: number;
  allocationCids: readonly string[];
  excludedAllocationCids?: readonly string[];
}

/** Match exact funds, permission count and allocation identities without relying on effect order. */
export function expectRecoveryEffects(
  preparation: { recoveryEffects: readonly RecoveryEffect[] },
  expected: RecoveryEffects,
): void {
  const effects = preparation.recoveryEffects;
  const funds = effects.filter((effect) => effect.kind === "RETURN_FUNDS");
  expect(funds).toHaveLength(expected.returnedFunds.length);
  expect(
    effects.filter((effect) => effect.kind === "RELEASE_PERMISSION"),
  ).toHaveLength(expected.releasedPermissions);
  expect(effects).toHaveLength(
    expected.returnedFunds.length + expected.releasedPermissions,
  );
  expect(new Set(effects.map((effect) => effect.allocationCid))).toEqual(
    new Set(expected.allocationCids),
  );
  for (const returned of expected.returnedFunds) {
    const matches = funds.filter(
      (effect) =>
        effect.instrument.admin === returned.instrument.admin &&
        effect.instrument.id === returned.instrument.id,
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]!.instrument).toEqual(returned.instrument);
    expectAmount(matches[0]!.amount, returned.amount);
  }
  for (const cid of expected.excludedAllocationCids ?? [])
    expect(effects.some((effect) => effect.allocationCid === cid)).toBe(false);
}

/** The durable request records one confirmed recovery. */
export async function expectRecoveryRecorded(
  ctx: Context,
  requestId: string,
): Promise<void> {
  const preparations = await ctx.database.rows<{ status: string }>(
    "SELECT status FROM request_preparations WHERE request_id=$1 AND action='RECOVER'",
    [requestId],
  );
  expect(preparations).toEqual([{ status: "CONFIRMED" }]);
}

export function expectCompleteDepositEffects(
  pool: PoolDetail,
  recovery: DepositRecovery,
  preparation: DepositPreparation,
): void {
  expect(preparation.action).toBe("RECOVER");
  expectRecoveryEffects(preparation, {
    returnedFunds: [
      {
        instrument: pool.settings.baseInstrumentId,
        amount: INITIAL_LIQUIDITY.base,
      },
      {
        instrument: pool.settings.quoteInstrumentId,
        amount: INITIAL_LIQUIDITY.quote,
      },
    ],
    releasedPermissions: 1,
    allocationCids: recovery.pending.allocationCids,
  });
}

export function expectWithdrawalRecoveryEffects(
  pool: PoolDetail,
  recovery: WithdrawalRecovery,
  preparation: WithdrawalPreparation,
): void {
  expectRecoveryEffects(preparation, {
    returnedFunds: [
      {
        instrument: pool.settings.lpTokenInstrumentId,
        amount: WITHDRAWAL_LIQUIDITY.lp,
      },
    ],
    releasedPermissions: 2,
    allocationCids: recovery.pending.allocationCids,
  });
}

export async function expectDepositRecovered(
  ctx: Context,
  pool: PoolDetail,
  recovery: DepositRecovery,
  recovered: DepositRequest,
): Promise<void> {
  expect(recovered.result).toBeNull();
  expect(recovered.settlementId).toBeNull();
  expect(recovered.canRecover).toBe(false);
  expectFundsRestored(
    recovery.before,
    await recovery.trader.client.tokens.balances(),
    [pool.settings.baseInstrumentId, pool.settings.quoteInstrumentId],
  );
  expect((await recovery.trader.client.lp.positions()).items).toEqual([]);
  await expectRequestRecorded(ctx, recovery.trader, recovered);
  await ctx.ledger.backing(pool.poolId);
}

export async function expectWithdrawalRecovered(
  ctx: Context,
  pool: PoolDetail,
  recovery: WithdrawalRecovery,
  recovered: WithdrawalRequest,
): Promise<void> {
  expect(recovered.result).toBeNull();
  const after = await recovery.trader.client.tokens.balances();
  for (const instrument of [
    pool.settings.baseInstrumentId,
    pool.settings.quoteInstrumentId,
  ])
    expectAmount(
      balance(after, instrument),
      balance(recovery.before, instrument),
    );
  await expectLiquidityPosition(recovery.trader, pool.poolId, {
    availableLp: INITIAL_LIQUIDITY.mintedLp,
    allocatedLp: "0",
    lpTokenSupply: INITIAL_LIQUIDITY.supply,
  });
  await expectRequestRecorded(ctx, recovery.trader, recovered);
  await ctx.ledger.backing(pool.poolId);
}
