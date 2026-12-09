import { Type, type Static } from '@sinclair/typebox';
import { createNonBlank } from './helpers.js';
import type { PoolReserves } from './liquidity.js';
import { PartyHint, type PartyChallenge, type PartyPreparation } from './party.js';

export const VENUE_DELEGATION_TEMPLATE = 'VenueDelegation:VenueDelegation';

export interface PoolSummary {
  poolId: string;
  name: string;
  baseSymbol: string;
  quoteSymbol: string;
  /** The fractional digits an amount of each token may carry. */
  baseDecimals: number;
  quoteDecimals: number;
  /** True for a trader with an active grant or an operator with an active delegation covering the pool. */
  hasPoolAccess: boolean;
  /** Quote units per base unit, or null when the current pool state is unavailable. */
  spotPrice: string | null;
  /** The LP token's instrument and the registry admin that issues it: the venue's DVV. */
  lpSymbol: string;
  lpAdmin: string;
  /** The reserves and LP supply, or null when the current pool state is unavailable. */
  reserves: PoolReserves | null;
}

export const DocumentCategory = Type.Union([Type.Literal('IDENTITY'), Type.Literal('ADDRESS'), Type.Literal('OTHER')]);

export type DocumentCategory = Static<typeof DocumentCategory>;

/** Metadata for a simulated document in the demo. The API receives only this metadata, so `simulated` is always true. */
export const OnboardingDocument = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    category: DocumentCategory,
    fileName: createNonBlank(200),
    mediaType: createNonBlank(120),
    sizeBytes: Type.Integer({ minimum: 0, maximum: 10_485_760 }),
    simulated: Type.Literal(true),
  },
  { additionalProperties: false },
);

export type OnboardingDocument = Static<typeof OnboardingDocument>;

/** The body of `POST /v1/onboardings`. Document IDs must be distinct. */
export const OnboardingApplication = Type.Object(
  {
    legalName: createNonBlank(120),
    countryCode: Type.String({ pattern: '^[A-Z]{2}$' }),
    documents: Type.Array(OnboardingDocument, { minItems: 1, maxItems: 10 }),
  },
  { additionalProperties: false },
);

export type OnboardingApplication = Static<typeof OnboardingApplication>;

export const OnboardingPath = Type.Object({ onboardingId: Type.String({ format: 'uuid' }) });

export type OnboardingPath = Static<typeof OnboardingPath>;

export const ApprovedPoolIds = Type.Array(createNonBlank(500), { minItems: 1, maxItems: 20 });

/** The body of a review. An approval names one to twenty pools; a rejection names none and has no party hint. */
export const ReviewDecision = Type.Union([
  Type.Object(
    {
      decision: Type.Literal('APPROVED'),
      approvedPoolIds: ApprovedPoolIds,
      partyHint: Type.Union([PartyHint, Type.Null()]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      decision: Type.Literal('REJECTED'),
      approvedPoolIds: Type.Array(Type.String(), { maxItems: 0 }),
      partyHint: Type.Null(),
    },
    { additionalProperties: false },
  ),
]);

export type ReviewDecision = Static<typeof ReviewDecision>;

export type Decision = ReviewDecision['decision'];

export interface Review {
  decision: Decision;
  approvedPoolIds: string[];
  partyHint: string | null;
  reviewedBy: string;
  reviewedAt: string;
}

/** One pool grant created by the issuance transaction. The grant is the on-ledger evidence of the approval. */
export interface LedgerStep {
  poolId: string;
  commandId: string;
  contractId: string;
  updateId: string;
  /** The DVV that signed the grant. */
  issuer: string;
}

export type OnboardingStatus =
  | 'AWAITING_REVIEW_AND_PARTY'
  | 'AWAITING_REVIEW'
  | 'REJECTED'
  | 'AWAITING_PARTY'
  | `PARTY_${'SUBMITTING' | 'REJECTED' | 'CONFLICT' | 'UNRESOLVED'}`
  | `LEDGER_${'PENDING' | 'SUBMITTING' | 'UNRESOLVED'}`
  | 'COMPLETED';

export interface Onboarding {
  id: string;
  accountId: string;
  application: OnboardingApplication;
  status: OnboardingStatus;
  createdAt: string;
  review: Review | null;
  party: PartyPreparation | null;
  pendingPartyChallenge: PartyChallenge | null;
  verifiedPartyId: string | null;
  ledgerSteps: LedgerStep[];
  suggestedPartyHint: string;
}

/** Returns the party name chosen by the operator, or the suggested name when the review has none. */
export function getRegistrationPartyHint(onboarding: Onboarding): string {
  return onboarding.review?.partyHint ?? onboarding.suggestedPartyHint;
}
