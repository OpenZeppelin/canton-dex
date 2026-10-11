import { listActivity } from '../../activity.js';
import { get, post, segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type {
  PrepareSwapInput,
  SubmitSignatureInput,
  Swap,
  SwapActivity,
  SwapActivityQuery,
  SwapPreparation,
  SwapQuote,
  SwapQuoteInput,
} from '../../types/swap.js';

/**
 * Swap quotes, signed requests, withdrawals and history for the caller.
 * Quoting reads pool state. Preparing builds a transaction for the wallet to
 * sign. Submitting sends that signed transaction to the ledger.
 */
export interface SwapsApi {
  /**
   * Estimates output against confirmed reserves without reserving funds or
   * submitting a transaction. Settlement reprices each request and must meet its
   * signed minimum output. Quote expiry limits when a new preparation can be created.
   */
  quote(input: SwapQuoteInput, options?: RequestOptions): Promise<SwapQuote>;
  /** Reuses a preparation with the same approved terms while its signing window is open; rejects changed terms. */
  prepare(input: PrepareSwapInput, options?: RequestOptions): Promise<SwapPreparation>;
  /**
   * Sends one HTTP attempt to submit the prepared transaction unchanged. The
   * response contains the current status and may already be READY. If the response
   * is lost, read the request to check its status. Repeating an admitted preparation
   * with the same signature returns the stored request without resubmitting it.
   */
  submit(input: SubmitSignatureInput, options?: RequestOptions): Promise<Swap>;
  /** Reads the caller's request. A request owned by another trader returns 404. */
  get(swapId: string, options?: RequestOptions): Promise<Swap>;
  /** Prepares withdrawal after the settlement deadline; reuses an unexpired or already signed preparation. */
  prepareCancellation(swapId: string, options?: RequestOptions): Promise<SwapPreparation>;
  /** Returns the current request status. WITHDRAWN confirms withdrawal; CANCELLED confirms venue release. */
  submitCancellation(swapId: string, input: SubmitSignatureInput, options?: RequestOptions): Promise<Swap>;
  /** Reads the caller's stored swap history, newest first. */
  activity(query?: SwapActivityQuery, options?: RequestOptions): Promise<SwapActivity>;
}

export function createSwapsApi(send: Send): SwapsApi {
  return {
    quote: async (input, options) => post(send, '/v1/swaps/quote', input, options),
    prepare: async (input, options) => post(send, '/v1/swaps/prepare', input, options),
    submit: async (input, options) => post(send, '/v1/swaps/submit', input, options),
    get: async (swapId, options) => get(send, `/v1/swaps/${segment(swapId)}`, options),
    prepareCancellation: async (swapId, options) =>
      send({ method: 'POST', path: `/v1/swaps/${segment(swapId)}/cancel/prepare` }, options),
    submitCancellation: async (swapId, input, options) =>
      post(send, `/v1/swaps/${segment(swapId)}/cancel/submit`, input, options),
    activity: (query, options) => listActivity(send, 'swap', query, options),
  };
}
