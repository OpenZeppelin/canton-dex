import type {
  InstrumentId,
  PoolDetail,
  PoolProposal,
} from "@canton-dex/client";
import { randomUUID } from "node:crypto";
import type { Actor, Context } from "../support/context.js";
import { createdEvents, TokenRules } from "../support/ledger.js";
import { text } from "../support/json.js";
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
  lpAllocationFactory?: string;
  lpSettlementFactory?: string;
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
  const factories = await dvv.client.governance.poolProposalOptions();
  const onlyFactory = (items: readonly { contractId: string }[]): string => {
    if (items.length !== 1)
      throw new Error(`Expected one LP factory, received ${items.length}`);
    return items[0]!.contractId;
  };
  await dvv.client.governance.decidePoolProposal(proposalId, {
    action: "accept",
    initialRatio: options.initialRatio ?? "20",
    lpAllocationFactory:
      options.lpAllocationFactory ?? onlyFactory(factories.allocationFactories),
    lpSettlementFactory:
      options.lpSettlementFactory ?? onlyFactory(factories.settlementFactories),
  });
  return waitForPoolProposal(
    options.operator ?? ctx.operator,
    proposalId,
    "CREATED",
  );
}

export async function additionalLpFactories(ctx: Context) {
  const registered = await ctx.database.one<{
    allocation_factory_id: string;
    ledger_user_id: string;
  }>(
    "SELECT allocation_factory_id,ledger_user_id FROM token_registries JOIN fixture_parties ON party_id=admin WHERE admin=$1",
    [ctx.dvv.partyId],
  );
  const rules = (
    await ctx.dvv.ledger.activeContracts(ctx.dvv.partyId, TokenRules)
  ).find((event) => event.contractId === registered.allocation_factory_id);
  if (!rules) throw new Error("Configured LP token rules are inactive");
  const submitted = await ctx.dvv.ledger.call(
    "POST",
    "/v2/commands/submit-and-wait",
    {
      userId: registered.ledger_user_id,
      commandId: randomUUID(),
      actAs: [ctx.dvv.partyId],
      commands: [
        {
          CreateCommand: {
            templateId: rules.templateId,
            createArguments: rules.createArgument,
          },
        },
      ],
    },
  );
  const events = createdEvents(
    await ctx.dvv.ledger.transaction(text(submitted, "updateId"), [
      ctx.dvv.partyId,
    ]),
  );
  if (events.length !== 1)
    throw new Error("Expected one additional LP registry");
  return {
    lpAllocationFactory: events[0]!.contractId,
    lpSettlementFactory: events[0]!.contractId,
  };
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
