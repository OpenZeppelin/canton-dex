import type {
  InstrumentId,
  PoolDetail,
  PoolProposal,
} from "@canton-dex/client";
import type { Actor, Context } from "../support/context.js";
import { waitForPoolProposal } from "./wait.js";

export interface ProposePoolOptions {
  name?: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  baseInstrumentId?: InstrumentId;
  quoteInstrumentId?: InstrumentId;
  feeBps?: string;
  operator?: Actor;
}

export interface ApprovePoolOptions {
  initialRatio?: string;
  dvv?: Actor;
  operator?: Actor;
}

export type CreatePoolOptions = ProposePoolOptions & ApprovePoolOptions;

/** Always submit a new proposal; duplicate pairs are never silently adopted. */
export async function proposePool(
  ctx: Context,
  options: ProposePoolOptions = {},
): Promise<PoolProposal> {
  const operator = options.operator ?? ctx.operator;
  const catalogue = await operator.client.admin.poolCreationOptions();
  const instrument = (symbol: string): InstrumentId => {
    const matches = catalogue.instruments.filter(
      (item) => item.symbol === symbol,
    );
    if (matches.length !== 1)
      throw new Error(
        `Expected one registered ${symbol} instrument, received ${matches.length}`,
      );
    const item = matches[0]!;
    return { admin: item.admin, id: item.id };
  };
  const baseSymbol = options.baseSymbol ?? "BTC";
  const quoteSymbol = options.quoteSymbol ?? "ETH";
  const proposed = await operator.client.admin.createPoolProposal({
    name: options.name ?? `${baseSymbol} / ${quoteSymbol}`,
    baseInstrumentId: options.baseInstrumentId ?? instrument(baseSymbol),
    quoteInstrumentId: options.quoteInstrumentId ?? instrument(quoteSymbol),
    feeBps: options.feeBps ?? "30",
  });
  return waitForPoolProposal(operator, proposed.proposalId, "PENDING");
}

export async function approvePool(
  ctx: Context,
  proposalId: string,
  options: ApprovePoolOptions = {},
): Promise<PoolProposal> {
  const dvv = options.dvv ?? ctx.dvv;
  await dvv.client.governance.decidePoolProposal(proposalId, {
    action: "accept",
    initialRatio: options.initialRatio ?? "20",
  });
  return waitForPoolProposal(
    options.operator ?? ctx.operator,
    proposalId,
    "CREATED",
  );
}

export async function createPool(
  ctx: Context,
  options: CreatePoolOptions = {},
): Promise<PoolDetail> {
  const proposed = await proposePool(ctx, options);
  const accepted = await approvePool(ctx, proposed.proposalId, options);
  if (accepted.poolId === null)
    throw new Error(`Created proposal ${accepted.proposalId} has no pool id`);
  return (options.operator ?? ctx.operator).client.pools.get(accepted.poolId);
}
