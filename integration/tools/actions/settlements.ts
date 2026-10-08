import type {
  RequestType,
  Settlement,
  SettlementPolicy,
  SettlementRequestRef,
  SettlementSelection,
  UpdateSettlementPolicy,
} from "@canton-dex/client";
import type { Actor, Context } from "../support/context.js";
import { settlementInput } from "../support/settlement-fixtures.js";
import { waitForStatus } from "./wait.js";

type SettlementOutcome = "CONFIRMED" | "REJECTED";

export interface RunSettlementOptions {
  selection?: SettlementSelection;
  actor?: Actor;
  idempotencyKey?: string;
  expected?: SettlementOutcome;
}

export interface SettleRequestsOptions extends Omit<
  RunSettlementOptions,
  "expected"
> {
  type?: RequestType;
  request?: SettlementRequestRef;
}

/** Configure setup against the current version; stale-version cases call the client directly. */
export async function setSettlementPolicy(
  ctx: Context,
  poolId: string,
  type: RequestType,
  input: Omit<UpdateSettlementPolicy, "expectedVersion">,
): Promise<SettlementPolicy> {
  const api = ctx.operator.client.admin.settlements;
  const current = await api.policy(poolId, type);
  return api.updatePolicy(poolId, type, {
    ...input,
    expectedVersion: current.version,
  });
}

export async function settleRequests(
  ctx: Context,
  poolId: string,
  options: SettleRequestsOptions = {},
): Promise<Settlement> {
  const api = (options.actor ?? ctx.operator).client.admin.settlements;
  let selection = options.selection;
  if (selection === undefined) {
    const preview =
      options.request === undefined
        ? await api.preview(poolId, options.type ?? "swap")
        : await api.previewRequest(poolId, options.request);
    if (!preview.executable)
      throw new Error(
        `Pool ${poolId} has no executable settlement: ${JSON.stringify(preview)}`,
      );
    selection = preview.selection;
  }
  return runSettlement(ctx, poolId, { ...options, selection });
}

export async function runSettlement(
  ctx: Context,
  poolId: string,
  options: RunSettlementOptions = {},
): Promise<Settlement> {
  const actor = options.actor ?? ctx.operator;
  const input = settlementInput({ selection: options.selection });
  if (options.idempotencyKey !== undefined)
    input.idempotencyKey = options.idempotencyKey;
  const started = await actor.client.admin.settlements.run(poolId, input);
  return waitForSettlement(ctx, started.settlementId, options.expected, actor);
}

export async function waitForSettlement(
  ctx: Context,
  settlementId: string | null,
  expected: SettlementOutcome = "CONFIRMED",
  actor: Actor = ctx.operator,
): Promise<Settlement> {
  if (settlementId === null)
    throw new Error(
      "Expected a settlement identifier from the completed request",
    );
  return waitForStatus(
    () => actor.client.admin.settlements.get(settlementId),
    [expected],
    ["CONFIRMED", "REJECTED", "CANCELLED"],
    `settlement ${settlementId}`,
  );
}

/** Deferral changes queue eligibility while retaining the trader's signed funds. */
export async function deferDeposit(
  ctx: Context,
  poolId: string,
  request: { requestId: string },
): Promise<void> {
  await ctx.operator.client.admin.settlements.setDeferred(
    poolId,
    { type: "deposit", requestId: request.requestId },
    true,
  );
}

export async function requeueDeposit(
  ctx: Context,
  poolId: string,
  request: { requestId: string },
): Promise<void> {
  await ctx.operator.client.admin.settlements.setDeferred(
    poolId,
    { type: "deposit", requestId: request.requestId },
    false,
  );
}
