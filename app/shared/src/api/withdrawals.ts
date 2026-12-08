import { Type, type Static } from '@sinclair/typebox';
import { DAML_DECIMAL_PLACES, DECIMAL, POSITIVE_DECIMAL, decimalToUnits, isSameAmount } from './amounts.js';
import { createNonBlank, toTimestampMicros } from './helpers.js';
import { verifyWithdrawalLimits } from '../withdrawal-quote.js';
import { MAX_LIQUIDITY_BPS } from './liquidity.js';
import {
  verifyLiquidityCommand,
  type LiquidityRequestPage,
  type LiquidityRequestRecord,
  type LiquidityRequestStatus,
  type LiquidityPreparation,
  type PoolInstrument,
} from './liquidity-requests.js';

export const REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE = 'PoolAccess_RequestLiquidityWithdrawal';

const lpAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
const payout = Type.String({ pattern: DECIMAL.source });
const tokenPrecision = Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES });

export const WithdrawalQuoteInput = Type.Object(
  {
    poolId: createNonBlank(500),
    lpAmount,
    toleranceBps: Type.Integer({ minimum: 0, maximum: MAX_LIQUIDITY_BPS }),
  },
  { additionalProperties: false },
);
export type WithdrawalQuoteInput = Static<typeof WithdrawalQuoteInput>;

/** TEMPORARY(withdrawal ticket signing): the unsigned request's body, deleted with the unsigned path. */
export const WithdrawalRequestInput = WithdrawalQuoteInput;
export type WithdrawalRequestInput = WithdrawalQuoteInput;

/** The venue's quote of a withdrawal: the payouts at the current reserves, the minima the trader signs and the deadline. */
export const WithdrawalQuote = Type.Object(
  {
    input: WithdrawalQuoteInput,
    stateCid: createNonBlank(500),
    baseAmount: payout,
    quoteAmount: payout,
    minBaseOut: payout,
    minQuoteOut: payout,
    baseDecimals: tokenPrecision,
    quoteDecimals: tokenPrecision,
    settlementDeadline: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);
export type WithdrawalQuote = Static<typeof WithdrawalQuote>;

export function isSameWithdrawalQuoteInput(left: WithdrawalQuoteInput, right: WithdrawalQuoteInput): boolean {
  return (
    left.poolId === right.poolId &&
    left.toleranceBps === right.toleranceBps &&
    isSameAmount(left.lpAmount, right.lpAmount)
  );
}

export function isSameWithdrawalQuote(left: WithdrawalQuote, right: WithdrawalQuote): boolean {
  const amounts = ['baseAmount', 'quoteAmount', 'minBaseOut', 'minQuoteOut'] as const;
  return (
    isSameWithdrawalQuoteInput(left.input, right.input) &&
    left.stateCid === right.stateCid &&
    left.baseDecimals === right.baseDecimals &&
    left.quoteDecimals === right.quoteDecimals &&
    toTimestampMicros(left.settlementDeadline) === toTimestampMicros(right.settlementDeadline) &&
    amounts.every((field) => isSameAmount(left[field], right[field]))
  );
}

export const WithdrawalTerms = Type.Object({
  requestId: Type.String(),
  lpAmount,
  minBaseOut: payout,
  minQuoteOut: payout,
  settlementDeadline: Type.String(),
});
export type WithdrawalTerms = Static<typeof WithdrawalTerms>;

export function toWithdrawalTerms(requestId: string, quote: WithdrawalQuote): WithdrawalTerms {
  const { input, minBaseOut, minQuoteOut, settlementDeadline } = quote;
  return { requestId, lpAmount: input.lpAmount, minBaseOut, minQuoteOut, settlementDeadline };
}

/** Matches the allocation reference produced by `Lib.Liquidity.withdrawalId`. */
export function toWithdrawalSettlementId(terms: WithdrawalTerms): string {
  const amounts = [terms.lpAmount, terms.minBaseOut, terms.minQuoteOut].map(decimalToUnits);
  return ['withdrawal', terms.requestId, ...amounts, toTimestampMicros(terms.settlementDeadline)].join(':');
}

/** The LP holding the withdrawal locks for burning. An alias, so it fits the holdings of any request choice. */
export type WithdrawalHoldings = { lpHoldingCid: string };

export type WithdrawalPreparation = LiquidityPreparation<
  WithdrawalQuote,
  { lpInstrument: PoolInstrument },
  WithdrawalHoldings
>;

/** Verifies the venue's command against the quote the trader actually reviewed, before either wallet signs. */
export function verifyWithdrawalCommand(
  { quote, command }: Pick<WithdrawalPreparation, 'quote' | 'command'>,
  reviewed: WithdrawalQuote,
  partyId: string,
): void {
  verifyWithdrawalLimits(reviewed);
  verifyLiquidityCommand(command, {
    isReviewedQuote: isSameWithdrawalQuote(quote, reviewed),
    partyId,
    poolId: reviewed.input.poolId,
    settlementDeadline: reviewed.settlementDeadline,
  });
}

/** TEMPORARY(withdrawal ticket signing): identifies equivalent unsigned terms across retries. */
export function getWithdrawalTermsKey({ poolId, lpAmount, toleranceBps }: WithdrawalRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(lpAmount)), toleranceBps]);
}

/** A withdrawal request as the operator lists it: the LP amount, the tolerance and where it stands. */
export interface WithdrawalRequest
  extends LiquidityRequestRecord,
    Pick<WithdrawalQuoteInput, 'lpAmount' | 'toleranceBps'> {
  /** TEMPORARY(withdrawal ticket signing): 'unsigned' until the unsigned path is deleted. */
  status: 'unsigned' | Exclude<LiquidityRequestStatus['outcome'], 'expired'>;
}

export type WithdrawalRequestPage = LiquidityRequestPage<WithdrawalRequest>;
