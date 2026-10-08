import type {
  DepositRequest,
  Swap,
  SwapDirection,
  WithdrawalRequest,
} from "@canton-dex/client";
import type { Context } from "../support/context.js";
import { signature } from "../support/signing.js";
import { settleRequests } from "./settlements.js";
import type { Trader } from "./traders.js";
import { waitForDeposit, waitForSwap, waitForWithdrawal } from "./wait.js";

export interface DepositOptions {
  maxBaseAmount?: string;
  maxQuoteAmount?: string;
  slippageBps?: number;
  settlementDeadline?: string;
  minLpOut?: string;
  minRatio?: string;
  maxRatio?: string;
}

export interface SwapOptions {
  direction?: SwapDirection;
  amountIn?: string;
  slippageBps?: number;
  settlementDeadline?: string;
  minOut?: string;
}

export interface WithdrawalOptions {
  lpAmount: string;
  slippageBps?: number;
  settlementDeadline?: string;
  minBaseOut?: string;
  minQuoteOut?: string;
}

export async function requestDeposit(
  trader: Trader,
  poolId: string,
  options: DepositOptions = {},
): Promise<DepositRequest> {
  const quote = await trader.client.lp.quoteDeposit({
    poolId,
    maxBaseAmount: options.maxBaseAmount ?? "0.01",
    maxQuoteAmount: options.maxQuoteAmount ?? "0.2",
    slippageBps: options.slippageBps ?? 100,
  });
  const prepared = await trader.client.lp.prepareDeposit({
    quoteId: quote.quoteId,
    minLpOut: options.minLpOut ?? quote.minLpOut,
    minRatio: options.minRatio ?? quote.minRatio,
    maxRatio: options.maxRatio ?? quote.maxRatio,
    settlementDeadline: options.settlementDeadline ?? quote.settlementDeadline,
  });
  await trader.client.lp.submitDeposit(signature(trader.key, prepared));
  return waitForDeposit(trader, prepared.requestId, "READY", "SETTLED");
}

export async function provideLiquidity(
  ctx: Context,
  trader: Trader,
  poolId: string,
  options: DepositOptions = {},
): Promise<DepositRequest> {
  const request = await requestDeposit(trader, poolId, options);
  if (request.status !== "SETTLED") {
    await settleRequests(ctx, poolId, {
      request: { type: "deposit", requestId: request.requestId },
    });
  }
  return waitForDeposit(trader, request.requestId, "SETTLED");
}

export async function prepareSwapSubmission(
  trader: Trader,
  poolId: string,
  options: SwapOptions = {},
) {
  const quote = await trader.client.swaps.quote({
    poolId,
    direction: options.direction ?? "BaseToQuote",
    amountIn: options.amountIn ?? "0.001",
    slippageBps: options.slippageBps ?? 100,
  });
  const input = {
    quoteId: quote.quoteId,
    minOut: options.minOut ?? quote.minOut,
    settlementDeadline: options.settlementDeadline ?? quote.settlementDeadline,
  };
  const prepared = await trader.client.swaps.prepare(input);
  return {
    quote,
    input,
    prepared,
    submission: signature(trader.key, prepared),
  };
}

export async function requestSwap(
  trader: Trader,
  poolId: string,
  options: SwapOptions = {},
): Promise<Swap> {
  const { prepared, submission } = await prepareSwapSubmission(
    trader,
    poolId,
    options,
  );
  await trader.client.swaps.submit(submission);
  return waitForSwap(trader, prepared.swapId, "READY", "SETTLED");
}

export async function prepareSwapCancellation(trader: Trader, swapId: string) {
  const prepared = await trader.client.swaps.prepareCancellation(swapId);
  return { prepared, submission: signature(trader.key, prepared) };
}

export async function cancelSwap(
  trader: Trader,
  swapId: string,
): Promise<Swap> {
  const { submission } = await prepareSwapCancellation(trader, swapId);
  await trader.client.swaps.submitCancellation(swapId, submission);
  return waitForSwap(trader, swapId, "WITHDRAWN");
}

export async function requestWithdrawal(
  trader: Trader,
  poolId: string,
  options: WithdrawalOptions,
): Promise<WithdrawalRequest> {
  const quote = await trader.client.lp.quoteWithdrawal({
    poolId,
    lpAmount: options.lpAmount,
    slippageBps: options.slippageBps ?? 100,
  });
  const prepared = await trader.client.lp.prepareWithdrawal({
    quoteId: quote.quoteId,
    minBaseOut: options.minBaseOut ?? quote.minBaseOut,
    minQuoteOut: options.minQuoteOut ?? quote.minQuoteOut,
    settlementDeadline: options.settlementDeadline ?? quote.settlementDeadline,
  });
  await trader.client.lp.submitWithdrawal(signature(trader.key, prepared));
  return waitForWithdrawal(trader, prepared.requestId, "READY", "SETTLED");
}
