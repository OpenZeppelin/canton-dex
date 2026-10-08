export const INITIAL_LIQUIDITY = {
  base: "0.04",
  quote: "1",
  minimumLp: "0.0000001",
  mintedLp: "0.1999999",
  supply: "0.2",
};

export const WITHDRAWAL_LIQUIDITY = {
  lp: "0.1",
  base: "0.02",
  quote: "0.5",
};

export function initialDeposit() {
  return {
    maxBaseAmount: INITIAL_LIQUIDITY.base,
    maxQuoteAmount: INITIAL_LIQUIDITY.quote,
    slippageBps: 0,
  };
}

export function withdrawal() {
  return { lpAmount: WITHDRAWAL_LIQUIDITY.lp, slippageBps: 0 };
}
