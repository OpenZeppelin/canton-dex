import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { decimalToUnits, isPositiveDecimal, isQuantized, positiveAmount, tokenPrecision } from './amounts.js';
import { contractIdText } from './helpers.js';
import { BASIS_POINTS } from './liquidity.js';

const venue = {
  operator: contractIdText,
  dvv: contractIdText,
  factoryCid: contractIdText,
  registryCid: contractIdText,
  settlementDeadline: Type.String(),
};
const token = Type.Object({ admin: contractIdText, id: contractIdText, decimals: tokenPrecision });
const seedToken = Type.Object({ ...token.properties, amount: positiveAmount }, { additionalProperties: false });

export const PoolProposalOptions = Type.Object({
  ...venue,
  tokens: Type.Array(token),
  reviewUntilMs: Type.Integer(),
});
export type PoolProposalOptions = Static<typeof PoolProposalOptions>;

const terms = {
  ...venue,
  base: seedToken,
  quote: seedToken,
  feeBps: Type.Integer({ minimum: 0, exclusiveMaximum: BASIS_POINTS }),
};
export const PoolProposalTerms = Type.Object(
  { ...terms, settlementDeadline: Type.String({ format: 'date-time' }) },
  { additionalProperties: false },
);
export type PoolProposalTerms = Static<typeof PoolProposalTerms>;

/** What the ledger decided about a published proposal. */
export const PublishedProposalStatus = Type.Union([
  Type.Literal('PENDING'),
  Type.Literal('CREATED'),
  Type.Literal('REJECTED'),
  Type.Literal('WITHDRAWN'),
  Type.Literal('EXPIRED'),
]);
export type PublishedProposalStatus = Static<typeof PublishedProposalStatus>;

/** Where one token of the seed stands: never funded, locked in its allocation, or back with the operator. */
const SeedLegState = Type.Union([Type.Literal('unfunded'), Type.Literal('locked'), Type.Literal('recovered')]);
export type SeedLegState = Static<typeof SeedLegState>;

/** Where the seed of a proposal whose pool was not created stands, and when the operator can recover it. */
export const SeedState = Type.Object({
  base: SeedLegState,
  quote: SeedLegState,
  recoverAfterMs: Type.Integer(),
  canRecover: Type.Boolean(),
});
export type SeedState = Static<typeof SeedState>;

/**
 * An operator's proposal: published with its ledger status, `UNPUBLISHED` until Canton confirms it, or `REFUSED` when
 * Canton refused its funding or publication, and its seed, if any is funded.
 */
export const PoolProposal = Type.Object({
  ...terms,
  requestId: contractIdText,
  status: Type.Union([PublishedProposalStatus, Type.Literal('UNPUBLISHED'), Type.Literal('REFUSED')]),
  seed: Type.Union([SeedState, Type.Null()]),
});
export type PoolProposal = Static<typeof PoolProposal>;

export const SeedRecovery = Type.Object(
  { side: Type.Union([Type.Literal('base'), Type.Literal('quote')]) },
  { additionalProperties: false },
);
export type SeedRecovery = Static<typeof SeedRecovery>;

export const PoolProposalReview = Type.Object({
  ...terms,
  proposalCid: contractIdText,
  requestId: contractIdText,
  provider: contractIdText,
  reviewUntilMs: Type.Integer(),
  reviewId: Type.Union([contractIdText, Type.Null()]),
});
export type PoolProposalReview = Static<typeof PoolProposalReview>;

export const PoolProposalDecision = Type.Object(
  { proposalCid: contractIdText, reviewId: contractIdText },
  { additionalProperties: false },
);
export type PoolProposalDecision = Static<typeof PoolProposalDecision>;

export const PoolAcceptance = Type.Object({ proposalCid: contractIdText, poolId: contractIdText });
export type PoolAcceptance = Static<typeof PoolAcceptance>;

export const PoolRejection = Type.Object({ proposalCid: contractIdText }, { additionalProperties: false });
export type PoolRejection = Static<typeof PoolRejection>;

export function getPoolProposalError(terms: PoolProposalTerms, options: PoolProposalOptions) {
  const { base, quote, feeBps } = terms;
  if (base.id === quote.id && base.admin === quote.admin) return 'Choose two different tokens.';
  if (!Value.Check(PoolProposalTerms.properties.feeBps, feeBps))
    return 'Enter a whole fee from 0 to 9999 basis points.';
  for (const { id, admin, decimals, amount } of [base, quote]) {
    const token = options.tokens.find((t) => t.id === id && t.admin === admin);
    if (!token || token.decimals !== decimals) return 'The venue tokens changed. Review the pair again.';
    if (!isPositiveDecimal(amount) || !isQuantized(amount, decimals))
      return `Enter a positive ${id} amount with at most ${String(decimals)} decimal places.`;
  }
  // Lib.Math.initialLpSupply compares the product rounded to 10 decimals. A half unit rounds up at 10^18.
  const a = decimalToUnits(base.amount);
  const b = decimalToUnits(quote.amount);
  if (a >= 10n ** 24n || b >= 10n ** 24n || a * b >= 10n ** 38n - 5_000_000_000n)
    return 'The initial deposit is too large.';
}
