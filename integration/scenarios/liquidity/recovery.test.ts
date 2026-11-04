import { afterAll, beforeAll, describe, it } from "vitest";
import {
  liquidityRecoveryFixture,
  prepareDepositRecovery,
  prepareWithdrawalRecovery,
  recoverDeposit,
  recoverWithdrawal,
  type LiquidityRecoveryFixture,
} from "../../tools/actions/liquidity.js";
import {
  expectCompleteDepositEffects,
  expectDepositRecovered,
  expectRecoveryRecorded,
  expectWithdrawalRecovered,
  expectWithdrawalRecoveryEffects,
} from "../../tools/assertions/recovery.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { additionalLpFactories } from "../../tools/actions/pools.js";

describe("Liquidity recovery", () => {
  let ctx: Context;
  let fixture: LiquidityRecoveryFixture;

  beforeAll(async () => {
    ctx = await createContext();
    fixture = await liquidityRecoveryFixture(
      ctx,
      await additionalLpFactories(ctx),
    );
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it.concurrent(
    "returns both tokens from an expired deposit and releases its permission",
    async () => {
      const { pool, complete } = fixture;
      const preparation = await prepareDepositRecovery(complete);
      expectCompleteDepositEffects(pool, complete, preparation);
      const recovered = await recoverDeposit(complete, preparation);
      await expectDepositRecovered(ctx, pool, complete, recovered);
      await expectRecoveryRecorded(ctx, complete.pending.requestId);
    },
  );

  it.concurrent(
    "unlocks expired LP without burning it and releases the receipt permissions",
    async () => {
      const { pool, withdrawal } = fixture;
      const preparation = await prepareWithdrawalRecovery(withdrawal);
      expectWithdrawalRecoveryEffects(pool, withdrawal, preparation);
      const recovered = await recoverWithdrawal(withdrawal, preparation);
      await expectWithdrawalRecovered(ctx, pool, withdrawal, recovered);
    },
  );
});
