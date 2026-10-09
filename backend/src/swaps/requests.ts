import { invalidBody } from '../platform/errors.js';
import { enumeration, instant, int, notBlank, text, uuid, type JsonObject } from '../platform/request.js';
import { DIRECTIONS, MAX_SLIPPAGE_BPS, type PrepareInput, type QuoteInput, type Submission } from './model.js';

/** Parses slippage basis points within the allowed range; missing or null defaults to zero. */
export function slippage(value: unknown): number {
  const bps = int(value) ?? 0;
  if (bps < 0 || bps > MAX_SLIPPAGE_BPS) throw invalidBody();
  return bps;
}

/** Parses the POST /v1/swaps/quote body. */
export function quoteInput(body: JsonObject): QuoteInput {
  const poolId = text(body.poolId);
  const direction = enumeration(body.direction, DIRECTIONS);
  const amountIn = text(body.amountIn);
  const slippageBps = slippage(body.slippageBps);
  if (!notBlank(poolId) || direction === null || !notBlank(amountIn)) throw invalidBody();
  return { poolId, direction, amountIn, slippageBps };
}

/** Parses the POST /v1/swaps/prepare body. */
export function prepareInput(body: JsonObject): PrepareInput {
  const quoteId = uuid(body.quoteId);
  const minOut = text(body.minOut);
  const settlementDeadline = instant(body.settlementDeadline);
  if (quoteId === null || !notBlank(minOut) || settlementDeadline === null) throw invalidBody();
  return { quoteId, minOut, settlementDeadline };
}

/** Parses a preparation ID and wallet signature for swap and liquidity submission or recovery. */
export function submission(body: JsonObject): Submission {
  const preparationId = uuid(body.preparationId);
  const signature = text(body.signature);
  if (preparationId === null || !notBlank(signature)) throw invalidBody();
  return { preparationId, signature };
}
