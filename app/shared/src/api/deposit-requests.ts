import { Type, type Static } from '@sinclair/typebox';
import { MAX_DEPOSIT_SLIPPAGE_BPS, verifyDepositLimits } from '../deposit-quote.js';
import { DAML_DECIMAL_PLACES, DECIMAL, POSITIVE_DECIMAL, decimalToUnits } from './amounts.js';
import { createNonBlank, toTimestampMicros } from './helpers.js';
import {
  findHolding,
  verifyLiquidityCommand,
  type HoldingCandidate,
  type LiquidityRequestPage,
  type LiquidityRequestRecord,
  type LiquidityRequestStatus,
  type LiquidityWalletCommand,
  type PoolInstrument,
  type SnapPreparation,
} from './liquidity-requests.js';

const depositAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
export const DepositRequestInput = Type.Object(
  { poolId: createNonBlank(500), baseAmount: depositAmount, quoteAmount: depositAmount },
  { additionalProperties: false },
);
export type DepositRequestInput = Static<typeof DepositRequestInput>;

export const REQUEST_LIQUIDITY_DEPOSIT_CHOICE = 'PoolAccess_RequestLiquidityDeposit';

export const DepositQuoteInput = Type.Object(
  {
    poolId: DepositRequestInput.properties.poolId,
    side: Type.Union([Type.Literal('base'), Type.Literal('quote')]),
    amount: depositAmount,
    slippageBps: Type.Integer({ minimum: 0, maximum: MAX_DEPOSIT_SLIPPAGE_BPS }),
  },
  { additionalProperties: false },
);
export type DepositQuoteInput = Static<typeof DepositQuoteInput>;

const depositLimits = {
  minLpOut: Type.String({ pattern: DECIMAL.source }),
  minRatio: depositAmount,
  maxRatio: depositAmount,
};
export const DepositQuote = Type.Object(
  {
    input: DepositQuoteInput,
    stateCid: DepositRequestInput.properties.poolId,
    baseAmount: depositAmount,
    quoteAmount: depositAmount,
    expectedLpAmount: depositAmount,
    baseDecimals: Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES }),
    quoteDecimals: Type.Integer({ minimum: 0, maximum: DAML_DECIMAL_PLACES }),
    ...depositLimits,
    settlementDeadline: Type.String({ format: 'date-time' }),
  },
  { additionalProperties: false },
);
export type DepositQuote = Static<typeof DepositQuote>;

export function isSameDepositQuoteInput(left: DepositQuoteInput, right: DepositQuoteInput): boolean {
  return (
    left.poolId === right.poolId &&
    left.side === right.side &&
    left.slippageBps === right.slippageBps &&
    decimalToUnits(left.amount) === decimalToUnits(right.amount)
  );
}

export function isSameDepositQuote(left: DepositQuote, right: DepositQuote): boolean {
  const amounts = ['baseAmount', 'quoteAmount', 'expectedLpAmount', 'minLpOut', 'minRatio', 'maxRatio'] as const;
  return (
    isSameDepositQuoteInput(left.input, right.input) &&
    left.stateCid === right.stateCid &&
    left.baseDecimals === right.baseDecimals &&
    left.quoteDecimals === right.quoteDecimals &&
    toTimestampMicros(left.settlementDeadline) === toTimestampMicros(right.settlementDeadline) &&
    amounts.every((field) => decimalToUnits(left[field]) === decimalToUnits(right[field]))
  );
}

export const DepositTerms = Type.Object({
  requestId: Type.String(),
  maxBaseAmount: depositAmount,
  maxQuoteAmount: depositAmount,
  ...depositLimits,
  settlementDeadline: Type.String(),
});
export type DepositTerms = Static<typeof DepositTerms>;

export function toDepositTerms(requestId: string, quote: DepositQuote): DepositTerms {
  const { baseAmount: maxBaseAmount, quoteAmount: maxQuoteAmount } = quote;
  const { minLpOut, minRatio, maxRatio, settlementDeadline } = quote;
  return { requestId, maxBaseAmount, maxQuoteAmount, minLpOut, minRatio, maxRatio, settlementDeadline };
}

/** Matches the allocation reference produced by `Lib.Liquidity.depositId`. */
export function toDepositSettlementId(terms: DepositTerms): string {
  const amounts = [terms.maxBaseAmount, terms.maxQuoteAmount, terms.minLpOut, terms.minRatio, terms.maxRatio];
  return ['deposit', terms.requestId, ...amounts.map(decimalToUnits), toTimestampMicros(terms.settlementDeadline)].join(
    ':',
  );
}

/** The two holdings the deposit locks, one per pool token. An alias, so it fits the holdings of any request choice. */
export type DepositHoldings = { baseHoldingCid: string; quoteHoldingCid: string };

/** Selects, per pool token, the first unlocked holding in the trader's basic account that covers its budget alone. */
export function selectDepositHoldings(
  candidates: readonly HoldingCandidate[],
  partyId: string,
  instruments: { base: PoolInstrument; quote: PoolInstrument },
  { maxBaseAmount, maxQuoteAmount }: Pick<DepositTerms, 'maxBaseAmount' | 'maxQuoteAmount'>,
): { outcome: 'selected'; holdings: DepositHoldings } | { outcome: 'missing'; instrumentId: string; amount: string } {
  const baseHoldingCid = findHolding(candidates, partyId, instruments.base, maxBaseAmount);
  if (!baseHoldingCid) return { outcome: 'missing', instrumentId: instruments.base.id, amount: maxBaseAmount };
  const quoteHoldingCid = findHolding(candidates, partyId, instruments.quote, maxQuoteAmount);
  if (!quoteHoldingCid) return { outcome: 'missing', instrumentId: instruments.quote.id, amount: maxQuoteAmount };
  return { outcome: 'selected', holdings: { baseHoldingCid, quoteHoldingCid } };
}

export type DepositPreparation = {
  outcome: 'prepared';
  requestId: string;
  quote: DepositQuote;
  command: LiquidityWalletCommand;
} & (
  | { wallet: 'cip103'; instruments: { base: PoolInstrument; quote: PoolInstrument } }
  | { wallet: 'snap'; holdings: DepositHoldings; snap: SnapPreparation }
);

/** Identifies equivalent deposit terms across retries, including amounts with different trailing zeros. */
export function getDepositTermsKey({ poolId, baseAmount, quoteAmount }: DepositRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(baseAmount)), String(decimalToUnits(quoteAmount))]);
}

export interface DepositRequest extends DepositRequestInput, LiquidityRequestRecord {
  status: 'unsigned' | Exclude<LiquidityRequestStatus['outcome'], 'expired'>;
}

export type DepositRequestPage = LiquidityRequestPage<DepositRequest>;

/** Verifies the venue's command against the quote the trader actually reviewed, before either wallet signs. */
export function verifyDepositCommand(
  { quote, command }: Pick<DepositPreparation, 'quote' | 'command'>,
  reviewed: DepositQuote,
  partyId: string,
): void {
  verifyDepositLimits(reviewed);
  // PoolState is the venue's quoted snapshot. The trader authorizes the explicit terms in the exercise.
  verifyLiquidityCommand(command, {
    isReviewedQuote: isSameDepositQuote(quote, reviewed),
    partyId,
    poolId: reviewed.input.poolId,
    settlementDeadline: reviewed.settlementDeadline,
  });
}
