import type { RunSettlementInput } from "@canton-dex/client";
import { randomUUID } from "node:crypto";

export function settlementInput(
  overrides: Partial<RunSettlementInput> = {},
): RunSettlementInput {
  return { idempotencyKey: randomUUID(), ...overrides };
}
