import type {
  DepositPreparation,
  DepositRequest,
  PoolDetail,
  PoolSnapshot,
  Settlement,
  TokenBalances,
  WithdrawalPreparation,
  WithdrawalRequest,
} from "@canton-dex/client";
import type { Context } from "../support/context.js";
import {
  eventually,
  RECOVERY_DEADLINE_SECONDS,
  secondsFromNow,
} from "../support/eventually.js";
import { initialDeposit, withdrawal } from "../support/liquidity-fixtures.js";
import { completeTogether } from "../support/parallel.js";
import { signature } from "../support/signing.js";
import { createPool, type ApprovePoolOptions } from "./pools.js";
import {
  provideLiquidity,
  requestDeposit,
  requestWithdrawal,
} from "./requests.js";
import { settleRequests } from "./settlements.js";
import { fundedTrader, type Trader } from "./traders.js";
import { waitForDeposit, waitForWithdrawal } from "./wait.js";

export interface LiquidityState {
  balances: TokenBalances;
  pool: PoolSnapshot;
}

export interface SettledDeposit {
  request: DepositRequest;
  settlement: Settlement;
}

export interface SettledWithdrawal {
  request: WithdrawalRequest;
  settlement: Settlement;
}

export interface InitialLiquidityFixture {
  pool: PoolDetail;
  trader: Trader;
}

export interface LiquidityFixture {
  pool: PoolDetail;
  depositor: Trader;
  withdrawer: Trader;
}

export async function liquidityState(
  ctx: Context,
  pool: PoolDetail,
  trader: Trader,
): Promise<LiquidityState> {
  const [balances, monitoring] = await Promise.all([
    trader.client.tokens.balances(),
    ctx.operator.client.admin.settlements.monitoring(pool.poolId),
  ]);
  return { balances, pool: monitoring.pool };
}

export async function settleDeposit(
  ctx: Context,
  trader: Trader,
  request: DepositRequest,
): Promise<SettledDeposit> {
  const settlement = await settleRequests(ctx, request.terms.poolId, {
    request: { type: "deposit", requestId: request.requestId },
  });
  return {
    settlement,
    request: await waitForDeposit(trader, request.requestId, "SETTLED"),
  };
}

export async function settleWithdrawal(
  ctx: Context,
  trader: Trader,
  request: WithdrawalRequest,
): Promise<SettledWithdrawal> {
  const settlement = await settleRequests(ctx, request.terms.poolId, {
    request: { type: "withdraw", requestId: request.requestId },
  });
  return {
    settlement,
    request: await waitForWithdrawal(trader, request.requestId, "SETTLED"),
  };
}

export async function initialLiquidityFixture(
  ctx: Context,
): Promise<InitialLiquidityFixture> {
  const pool = await createPool(ctx, { initialRatio: "25" });
  const trader = await fundedTrader(ctx, {
    name: "initial-provider",
    poolIds: [pool.poolId],
  });
  return { pool, trader };
}

/** The common pool is funded before any test; each case acts on its own trader. */
export async function liquidityFixture(
  ctx: Context,
  factories: Pick<
    ApprovePoolOptions,
    "lpAllocationFactory" | "lpSettlementFactory"
  > = {},
): Promise<LiquidityFixture> {
  const pool = await createPool(ctx, { initialRatio: "25", ...factories });
  const [depositor, withdrawer] = await completeTogether([
    fundedTrader(ctx, {
      name: "proportional-provider",
      poolIds: [pool.poolId],
    }),
    fundedTrader(ctx, { name: "withdrawal-provider", poolIds: [pool.poolId] }),
  ]);
  await provideLiquidity(ctx, withdrawer, pool.poolId, initialDeposit());
  return { pool, depositor, withdrawer };
}

export interface DepositRecovery {
  trader: Trader;
  before: TokenBalances;
  pending: DepositRequest;
}

export interface WithdrawalRecovery {
  trader: Trader;
  before: TokenBalances;
  pending: WithdrawalRequest;
}

export interface LiquidityRecoveryFixture {
  pool: PoolDetail;
  complete: DepositRecovery;
  withdrawal: WithdrawalRecovery;
}

export async function liquidityRecoveryFixture(
  ctx: Context,
  factories: Pick<
    ApprovePoolOptions,
    "lpAllocationFactory" | "lpSettlementFactory"
  > = {},
): Promise<LiquidityRecoveryFixture> {
  const pool = await createPool(ctx, { initialRatio: "25", ...factories });
  const [complete, provider] = await completeTogether([
    fundedTrader(ctx, { name: "deposit-owner", poolIds: [pool.poolId] }),
    fundedTrader(ctx, { name: "withdrawal-owner", poolIds: [pool.poolId] }),
  ]);
  const before = await complete.client.tokens.balances();
  const pending = await requestDeposit(complete, pool.poolId, {
    ...initialDeposit(),
    settlementDeadline: secondsFromNow(RECOVERY_DEADLINE_SECONDS),
  });
  await provideLiquidity(ctx, provider, pool.poolId, initialDeposit());
  const withdrawalBefore = await provider.client.tokens.balances();
  const withdrawalPending = await requestWithdrawal(provider, pool.poolId, {
    ...withdrawal(),
    settlementDeadline: secondsFromNow(RECOVERY_DEADLINE_SECONDS),
  });
  return {
    pool,
    complete: { trader: complete, before, pending },
    withdrawal: {
      trader: provider,
      before: withdrawalBefore,
      pending: withdrawalPending,
    },
  };
}

export async function prepareDepositRecovery({
  trader,
  pending,
}: DepositRecovery): Promise<DepositPreparation> {
  await eventually(
    () => trader.client.lp.getDeposit(pending.requestId),
    (request) => request.canRecover,
    {
      label: "deposit expiry",
      timeoutMs: 90_000,
      pollMs: 1_000,
      notBefore: pending.terms.settlementDeadline,
    },
  );
  return trader.client.lp.prepareDepositCancellation(pending.requestId);
}

export async function prepareWithdrawalRecovery({
  trader,
  pending,
}: WithdrawalRecovery): Promise<WithdrawalPreparation> {
  await eventually(
    () => trader.client.lp.getWithdrawal(pending.requestId),
    (request) => request.canRecover,
    {
      label: "withdrawal expiry",
      timeoutMs: 90_000,
      pollMs: 1_000,
      notBefore: pending.terms.settlementDeadline,
    },
  );
  return trader.client.lp.prepareWithdrawalCancellation(pending.requestId);
}

export async function recoverDeposit(
  { trader, pending }: DepositRecovery,
  preparation: DepositPreparation,
): Promise<DepositRequest> {
  await trader.client.lp.submitDepositCancellation(
    pending.requestId,
    signature(trader.key, preparation),
  );
  return waitForDeposit(trader, pending.requestId, "RECOVERED");
}

export async function recoverWithdrawal(
  { trader, pending }: WithdrawalRecovery,
  preparation: WithdrawalPreparation,
): Promise<WithdrawalRequest> {
  await trader.client.lp.submitWithdrawalCancellation(
    pending.requestId,
    signature(trader.key, preparation),
  );
  return waitForWithdrawal(trader, pending.requestId, "RECOVERED");
}
