import type {
  CreatePoolProposal,
  PoolCreationOptions,
} from "@canton-dex/client";

export function poolProposalInput(
  options: PoolCreationOptions,
  overrides: Partial<CreatePoolProposal> = {},
): CreatePoolProposal {
  const instrument = (symbol: string) => {
    const item = options.instruments.find((item) => item.symbol === symbol);
    if (!item) throw new Error(`Bootstrap did not register ${symbol}`);
    return { admin: item.admin, id: item.id };
  };
  return {
    name: "BTC/ETH",
    baseInstrumentId: instrument("BTC"),
    quoteInstrumentId: instrument("ETH"),
    feeBps: "30",
    ...overrides,
  };
}
