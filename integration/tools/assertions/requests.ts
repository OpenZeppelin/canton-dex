import type {
  DepositRequest,
  Swap,
  WithdrawalRequest,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Actor, Context } from "../support/context.js";
import { expectAmount, units } from "../support/decimal.js";

/** Correlate public request state with durable SQL and independent Canton evidence. */
export async function expectRequestRecorded(
  ctx: Context,
  trader: Actor,
  request: DepositRequest | WithdrawalRequest | Swap,
): Promise<void> {
  const id = "swapId" in request ? request.swapId : request.requestId;
  const family =
    "swapId" in request
      ? "swap"
      : request.kind === "DEPOSIT"
        ? "deposit"
        : "withdraw";
  const row = await ctx.database.one<{
    family: string;
    status: string;
    settlement_id: string | null;
    update_id: string | null;
    error_code: string | null;
    allocation_cids: string[];
    result: unknown;
    amount_out: string | null;
  }>(
    "SELECT family,status,settlement_id,update_id,error_code,allocation_cids,result,amount_out FROM requests WHERE id=$1",
    [id],
  );
  expect(row).toMatchObject({
    family,
    status: request.status,
    settlement_id: request.settlementId,
    update_id: request.updateId,
    error_code: request.errorCode,
    allocation_cids: [...request.allocationCids],
  });
  if ("result" in request) expect(row.result).toEqual(request.result);
  else if (request.amountOut !== null)
    expectAmount(row.amount_out!, request.amountOut);
  const preparations = await ctx.database.rows<{ status: string }>(
    "SELECT status FROM request_preparations WHERE request_id=$1 AND action='SUBMIT'",
    [id],
  );
  expect(preparations).toEqual([{ status: "CONFIRMED" }]);
  expect(request.updateId).not.toBeNull();
  expect(
    await ctx.ledger.transaction(request.updateId!, [
      trader.partyId,
      ctx.dvv.partyId,
      ctx.operator.partyId,
    ]),
  ).toMatchObject({ updateId: request.updateId });
  const ledger = await trader.ledger.snapshot(
    trader.partyId,
    request.allocationCids,
  );
  if (
    ["SETTLED", "RECOVERED", "WITHDRAWN", "CANCELLED"].includes(request.status)
  ) {
    expect([...ledger.activeAllocationIds]).toEqual([]);
  } else if (request.status === "READY") {
    expect(new Set(ledger.activeAllocationIds)).toEqual(
      new Set(request.allocationCids),
    );
  }
  const balances = await trader.client.tokens.balances();
  for (const token of balances.balances) {
    expect(ledger.available.get(token.instrument.id) ?? 0n).toBe(
      units(token.available),
    );
    expect(ledger.locked.get(token.instrument.id) ?? 0n).toBe(
      units(token.locked),
    );
  }
}
