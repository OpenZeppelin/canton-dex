/**
 * Liquidity quotes, signed requests, recovery and positions.
 *
 * @remarks
 * createDexClient exposes lp alongside swaps and tokens. These APIs share the HTTP transport.
 *
 * @packageDocumentation
 */
import type { RequestOptions } from '../../types/common.js';
import type {
  DepositPreparation,
  DepositQuote,
  DepositQuoteInput,
  DepositRequest,
  LiquidityActivity,
  LiquidityActivityQuery,
  LpPositions,
  PrepareDepositInput,
  PrepareWithdrawalInput,
  WithdrawalPreparation,
  WithdrawalQuote,
  WithdrawalQuoteInput,
  WithdrawalRequest,
} from '../../types/liquidity.js';
import type { SubmitSignatureInput } from '../../types/swap.js';
import { get, post, segment, type Send } from '../../core/http.js';
import { listActivity } from '../../activity.js';

/** Deposits, withdrawals and recovery after a request's settlement deadline. */
export interface LpApi {
  quoteDeposit(input: DepositQuoteInput, options?: RequestOptions): Promise<DepositQuote>;
  /** Reuses a preparation with the same approved terms while its signing window is open; rejects changed terms. */
  prepareDeposit(input: PrepareDepositInput, options?: RequestOptions): Promise<DepositPreparation>;
  /**
   * Sends one HTTP attempt. After a lost response, read the request. Repeating an
   * admitted preparation with the same signature returns its current status without resubmitting.
   */
  submitDeposit(input: SubmitSignatureInput, options?: RequestOptions): Promise<DepositRequest>;
  getDeposit(depositId: string, options?: RequestOptions): Promise<DepositRequest>;
  quoteWithdrawal(input: WithdrawalQuoteInput, options?: RequestOptions): Promise<WithdrawalQuote>;
  prepareWithdrawal(input: PrepareWithdrawalInput, options?: RequestOptions): Promise<WithdrawalPreparation>;
  /**
   * Sends one HTTP attempt. After a lost response, read the request. Repeating an
   * admitted preparation with the same signature returns its current status without resubmitting.
   */
  submitWithdrawal(input: SubmitSignatureInput, options?: RequestOptions): Promise<WithdrawalRequest>;
  getWithdrawal(withdrawalId: string, options?: RequestOptions): Promise<WithdrawalRequest>;
  /** Lists the caller's LP positions, including pools they cannot currently trade in. */
  positions(options?: RequestOptions): Promise<LpPositions>;
  deposits(query?: LiquidityActivityQuery, options?: RequestOptions): Promise<LiquidityActivity<DepositRequest>>;
  withdrawals(query?: LiquidityActivityQuery, options?: RequestOptions): Promise<LiquidityActivity<WithdrawalRequest>>;
  prepareDepositCancellation(depositId: string, options?: RequestOptions): Promise<DepositPreparation>;
  submitDepositCancellation(
    depositId: string,
    input: SubmitSignatureInput,
    options?: RequestOptions,
  ): Promise<DepositRequest>;
  prepareWithdrawalCancellation(withdrawalId: string, options?: RequestOptions): Promise<WithdrawalPreparation>;
  submitWithdrawalCancellation(
    withdrawalId: string,
    input: SubmitSignatureInput,
    options?: RequestOptions,
  ): Promise<WithdrawalRequest>;
}

export function createLpApi(send: Send): LpApi {
  return {
    quoteDeposit: async (input, options) => post(send, '/v1/lp/deposit/quote', input, options),
    prepareDeposit: async (input, options) => post(send, '/v1/lp/deposit/prepare', input, options),
    submitDeposit: async (input, options) => post(send, '/v1/lp/deposit/submit', input, options),
    getDeposit: async (depositId, options) => get(send, `/v1/lp/deposit/${segment(depositId)}`, options),
    quoteWithdrawal: async (input, options) => post(send, '/v1/lp/withdraw/quote', input, options),
    prepareWithdrawal: async (input, options) => post(send, '/v1/lp/withdraw/prepare', input, options),
    submitWithdrawal: async (input, options) => post(send, '/v1/lp/withdraw/submit', input, options),
    getWithdrawal: async (withdrawalId, options) => get(send, `/v1/lp/withdraw/${segment(withdrawalId)}`, options),
    positions: async (options) => get(send, '/v1/lp/positions', options),
    deposits: (query, options) => listActivity(send, 'deposit', query, options),
    withdrawals: (query, options) => listActivity(send, 'withdraw', query, options),
    prepareDepositCancellation: async (depositId, options) =>
      send({ method: 'POST', path: `/v1/lp/deposit/${segment(depositId)}/cancel/prepare` }, options),
    submitDepositCancellation: async (depositId, input, options) =>
      post(send, `/v1/lp/deposit/${segment(depositId)}/cancel/submit`, input, options),
    prepareWithdrawalCancellation: async (withdrawalId, options) =>
      send({ method: 'POST', path: `/v1/lp/withdraw/${segment(withdrawalId)}/cancel/prepare` }, options),
    submitWithdrawalCancellation: async (withdrawalId, input, options) =>
      post(send, `/v1/lp/withdraw/${segment(withdrawalId)}/cancel/submit`, input, options),
  };
}
