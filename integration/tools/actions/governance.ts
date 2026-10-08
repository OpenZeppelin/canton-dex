import type { PoolDetail } from "@canton-dex/client";
import type { Context } from "../support/context.js";
import { eventually } from "../support/eventually.js";

export async function bootstrapPool(
  ctx: Context,
  baseSymbol: string,
  quoteSymbol = "USDC",
): Promise<PoolDetail> {
  const options = await ctx.operator.client.admin.poolCreationOptions();
  const catalogue = await ctx.operator.client.admin.listPools();
  const instrument = (symbol: string) => {
    const matches = options.instruments.filter(
      (item) => item.symbol === symbol,
    );
    if (matches.length !== 1) {
      throw new Error(`Expected one registered ${symbol} instrument`);
    }
    return matches[0]!;
  };
  const base = instrument(baseSymbol);
  const quote = instrument(quoteSymbol);
  const matches = catalogue.filter(
    (pool) =>
      pool.settings.baseInstrumentId.admin === base.admin &&
      pool.settings.baseInstrumentId.id === base.id &&
      pool.settings.quoteInstrumentId.admin === quote.admin &&
      pool.settings.quoteInstrumentId.id === quote.id,
  );
  if (matches.length !== 1) {
    throw new Error(`Expected one bootstrap ${baseSymbol}/${quoteSymbol} pool`);
  }
  return matches[0]!;
}

/** Activate the successor on one fixture pool before transferring another. */
export async function activateSuccessor(
  ctx: Context,
  poolId: string,
): Promise<void> {
  await ctx.dvv.client.governance.propose(poolId, ctx.successor.partyId);
  await ctx.successor.client.governance.decide(poolId, "accept");
  await eventually(
    () => ctx.successor.client.governance.status(),
    (status) =>
      status.operating &&
      status.pools.some(
        (pool) =>
          pool.poolId === poolId &&
          pool.currentOperator === ctx.successor.partyId &&
          pool.operatorReady &&
          pool.delegated &&
          !pool.operatorChangePending,
      ),
    { label: "Successor active on its first pool" },
  );
}
