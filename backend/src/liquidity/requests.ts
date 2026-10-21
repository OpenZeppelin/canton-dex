import { instant, notBlank, text, uuid, type JsonObject } from '../platform/request.js';
import { invalidBody, validateField } from '../platform/errors.js';
import { slippage } from '../swaps/requests.js';
import type { DepositQuoteInput, PrepareDepositInput, PrepareWithdrawalInput, WithdrawalQuoteInput } from './model.js';

/** Parses the POST /v1/lp/deposit/quote body. */
export function depositQuoteInput(body: JsonObject): DepositQuoteInput {
  const poolId = validateField('poolId', () => text(body.poolId));
  const maxBaseAmount = validateField('maxBaseAmount', () => text(body.maxBaseAmount));
  const maxQuoteAmount = validateField('maxQuoteAmount', () => text(body.maxQuoteAmount));
  const slippageBps = slippage(body.slippageBps);
  if (!notBlank(poolId)) throw invalidBody('poolId');
  if (!notBlank(maxBaseAmount)) throw invalidBody('maxBaseAmount');
  if (!notBlank(maxQuoteAmount)) throw invalidBody('maxQuoteAmount');
  return { poolId, maxBaseAmount, maxQuoteAmount, slippageBps };
}

/** Parses the POST /v1/lp/withdraw/quote body. */
export function withdrawalQuoteInput(body: JsonObject): WithdrawalQuoteInput {
  const poolId = validateField('poolId', () => text(body.poolId));
  const lpAmount = validateField('lpAmount', () => text(body.lpAmount));
  const slippageBps = slippage(body.slippageBps);
  if (!notBlank(poolId)) throw invalidBody('poolId');
  if (!notBlank(lpAmount)) throw invalidBody('lpAmount');
  return { poolId, lpAmount, slippageBps };
}

/** Parses the POST /v1/lp/deposit/prepare body. */
export function prepareDepositInput(body: JsonObject): PrepareDepositInput {
  const quoteId = uuid(body.quoteId);
  const minLpOut = text(body.minLpOut);
  const minRatio = text(body.minRatio);
  const maxRatio = text(body.maxRatio);
  const settlementDeadline = instant(body.settlementDeadline);
  if (quoteId === null || !notBlank(minLpOut) || !notBlank(minRatio) || !notBlank(maxRatio)) throw invalidBody();
  if (settlementDeadline === null) throw invalidBody();
  return { quoteId, minLpOut, minRatio, maxRatio, settlementDeadline };
}

/** Parses the POST /v1/lp/withdraw/prepare body. */
export function prepareWithdrawalInput(body: JsonObject): PrepareWithdrawalInput {
  const quoteId = uuid(body.quoteId);
  const minBaseOut = text(body.minBaseOut);
  const minQuoteOut = text(body.minQuoteOut);
  const settlementDeadline = instant(body.settlementDeadline);
  if (quoteId === null || !notBlank(minBaseOut) || !notBlank(minQuoteOut) || settlementDeadline === null) {
    throw invalidBody();
  }
  return { quoteId, minBaseOut, minQuoteOut, settlementDeadline };
}
