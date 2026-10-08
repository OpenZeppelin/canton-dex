import type {
  InstrumentId,
  LpPosition,
  TokenBalances,
} from "@canton-dex/client";
import type { Actor } from "../support/context.js";
import { expectAmount } from "../support/decimal.js";

export function balance(
  balances: TokenBalances,
  instrument: InstrumentId,
  field: "available" | "locked" | "total" = "available",
): string {
  const found = balances.balances.find(
    (item) =>
      item.instrument.admin === instrument.admin &&
      item.instrument.id === instrument.id,
  );
  if (!found) throw new Error(`Balance missing for ${instrument.id}`);
  return found[field];
}

export async function expectBalance(
  trader: Actor,
  instrument: InstrumentId,
  available: string,
): Promise<void> {
  expectAmount(
    balance(await trader.client.tokens.balances(), instrument),
    available,
  );
}

export function expectFundsRestored(
  before: TokenBalances,
  after: TokenBalances,
  instruments: readonly InstrumentId[],
): void {
  for (const instrument of instruments) {
    expectAmount(balance(after, instrument), balance(before, instrument));
    expectAmount(balance(after, instrument, "locked"), "0");
  }
}

export async function position(
  trader: Actor,
  poolId: string,
): Promise<LpPosition> {
  const found = (await trader.client.lp.positions()).items.find(
    (item) => item.poolId === poolId,
  );
  if (!found) throw new Error(`LP position missing for ${poolId}`);
  return found;
}
