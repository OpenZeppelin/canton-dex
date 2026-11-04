import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  liquidityFixture,
  liquidityState,
  settleDeposit,
  settleWithdrawal,
  type LiquidityFixture,
} from "../../tools/actions/liquidity.js";
import {
  requestDeposit,
  requestWithdrawal,
} from "../../tools/actions/requests.js";
import {
  expectDepositAllocated,
  expectProportionalLiquidity,
  expectWithdrawalAllocated,
  expectWithdrawalPaid,
} from "../../tools/assertions/liquidity.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { additionalLpFactories } from "../../tools/actions/pools.js";
import { Pool } from "../../tools/support/ledger.js";
import { record } from "../../tools/support/json.js";

describe("Liquidity", () => {
  let ctx: Context;
  let fixture: LiquidityFixture;
  let factories: Awaited<ReturnType<typeof additionalLpFactories>>;
  let defaults: {
    allocation_factory_id: string;
    settlement_factory_id: string;
  };

  beforeAll(async () => {
    ctx = await createContext();
    defaults = await ctx.database.one(
      "SELECT allocation_factory_id,settlement_factory_id FROM token_registries WHERE admin=$1",
      [ctx.dvv.partyId],
    );
    factories = await additionalLpFactories(ctx);
    fixture = await liquidityFixture(ctx, factories);
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it("uses the DVV's selected LP factories without changing issuer defaults", async () => {
    const options = await ctx.dvv.client.governance.poolProposalOptions();
    expect(options.allocationFactories.map((item) => item.contractId)).toEqual(
      expect.arrayContaining([
        defaults.allocation_factory_id,
        factories.lpAllocationFactory,
      ]),
    );
    expect(options.settlementFactories.map((item) => item.contractId)).toEqual(
      expect.arrayContaining([
        defaults.settlement_factory_id,
        factories.lpSettlementFactory,
      ]),
    );
    expect(factories.lpAllocationFactory).not.toBe(
      defaults.allocation_factory_id,
    );
    expect(
      await ctx.database.one(
        "SELECT allocation_factory_id,settlement_factory_id FROM token_registries WHERE admin=$1",
        [ctx.dvv.partyId],
      ),
    ).toEqual(defaults);
    const event = (
      await ctx.dvv.ledger.activeContracts(ctx.dvv.partyId, Pool)
    ).find((candidate) => candidate.contractId === fixture.pool.poolId);
    expect(event).toBeDefined();
    expect(record(record(event!.createArgument).lpToken)).toMatchObject({
      allocationFactory: factories.lpAllocationFactory,
      settlementFactory: factories.lpSettlementFactory,
    });
  });

  it("returns unused quote tokens from a proportional deposit", async () => {
    const { pool, depositor } = fixture;
    const input = {
      maxBaseAmount: "0.02",
      maxQuoteAmount: "1",
      slippageBps: 0,
    };
    const before = await liquidityState(ctx, pool, depositor);
    const pending = await requestDeposit(depositor, pool.poolId, input);
    await expectDepositAllocated(ctx, pool, depositor, pending, input);
    const deposited = await settleDeposit(ctx, depositor, pending);
    await expectProportionalLiquidity(ctx, pool, depositor, before, deposited, {
      baseIn: "0.02",
      quoteIn: "0.5",
      quoteRefund: "0.5",
      lpOut: "0.1",
    });
  });

  it("burns LP and pays both pool tokens", async () => {
    const { pool, withdrawer } = fixture;
    const input = { lpAmount: "0.1", slippageBps: 0 };
    const before = await liquidityState(ctx, pool, withdrawer);
    const pending = await requestWithdrawal(withdrawer, pool.poolId, input);
    await expectWithdrawalAllocated(
      ctx,
      pool,
      withdrawer,
      pending,
      input.lpAmount,
    );
    const withdrawn = await settleWithdrawal(ctx, withdrawer, pending);
    await expectWithdrawalPaid(ctx, pool, withdrawer, before, withdrawn, {
      lpBurned: "0.1",
      baseOut: "0.02",
      quoteOut: "0.5",
    });
  });

  it("rejects a withdrawal above the trader's LP balance", async () => {
    const { pool, withdrawer } = fixture;
    await expect(
      withdrawer.client.lp.quoteWithdrawal({
        poolId: pool.poolId,
        lpAmount: "0.3",
        slippageBps: 100,
      }),
    ).rejects.toThrow("HTTP 409: Available token balance is too small");
  });
});
