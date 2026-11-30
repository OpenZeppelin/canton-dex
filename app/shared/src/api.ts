/**
 * The HTTP API's request and response shapes, declared once for the backend, the client and the web app.
 * Request bodies are schemas: the backend validates with them and the web app checks its forms against
 * them. IDs, party identifiers, contract IDs and keys are opaque strings; timestamps are ISO-8601.
 */
import { Type, type Static } from '@sinclair/typebox';

const nonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });

export type Role = 'TRADER' | 'OPERATOR';

/** `partyId` is null until onboarding confirms the trader's party. */
export interface Profile {
  accountId: string;
  displayName: string;
  role: Role;
  partyId: string | null;
}

/** The active Canton Ledger API user that the approved trader's Gateway session must match. */
export interface WalletUser {
  userId: string;
}

export interface PoolSummary {
  poolId: string;
  name: string;
}

export const DocumentCategory = Type.Union([Type.Literal('IDENTITY'), Type.Literal('ADDRESS'), Type.Literal('OTHER')]);
export type DocumentCategory = Static<typeof DocumentCategory>;

/** Metadata for a simulated document in the demo. The API receives only this metadata, so `simulated` is always true. */
export const OnboardingDocument = Type.Object(
  {
    id: Type.String({ format: 'uuid' }),
    category: DocumentCategory,
    fileName: nonBlank(200),
    mediaType: nonBlank(120),
    sizeBytes: Type.Integer({ minimum: 0, maximum: 10_485_760 }),
    simulated: Type.Literal(true),
  },
  { additionalProperties: false },
);
export type OnboardingDocument = Static<typeof OnboardingDocument>;

/** The body of `POST /v1/onboardings`. Document IDs must be distinct. */
export const OnboardingApplication = Type.Object(
  {
    legalName: nonBlank(120),
    countryCode: Type.String({ pattern: '^[A-Z]{2}$' }),
    documents: Type.Array(OnboardingDocument, { minItems: 1, maxItems: 10 }),
  },
  { additionalProperties: false },
);
export type OnboardingApplication = Static<typeof OnboardingApplication>;

export const OnboardingPath = Type.Object({ onboardingId: Type.String({ format: 'uuid' }) });
export type OnboardingPath = Static<typeof OnboardingPath>;

/** The name part of a party identifier, such as `dex_acme`. */
export const PartyHint = Type.String({ pattern: '^dex_[a-z0-9][a-z0-9_]*$', maxLength: 64 });

export const ApprovedPoolIds = Type.Array(nonBlank(500), { minItems: 1, maxItems: 20 });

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

/** The body of `POST /v1/onboardings/:id/party/prepare`: base64 DER SubjectPublicKeyInfo, Ed25519 or secp256k1. */
export const PartyKey = Type.Object({ publicKey: nonBlank(200) }, { additionalProperties: false });
export type PartyKey = Static<typeof PartyKey>;

// Canton splits on the first ::. Each component may contain a single colon or spaces.
const partyIdPattern = /^(?:(?!::)[A-Za-z0-9:_ -]){1,185}::(?:(?!::)[A-Za-z0-9:_ -]){1,68}$/;
export const PartyId = Type.String({ pattern: partyIdPattern.source });

export function isPartyId(value: unknown): value is string {
  return typeof value === 'string' && partyIdPattern.test(value);
}

export const PartyChallengeRequest = Type.Object({ partyId: PartyId }, { additionalProperties: false });
export type PartyChallengeRequest = Static<typeof PartyChallengeRequest>;

const preparationId = Type.String({ format: 'uuid' });
export const PartyConfirmation = Type.Object({ preparationId }, { additionalProperties: false });
export type PartyConfirmation = Static<typeof PartyConfirmation>;

/** The wallet creates a Ping using the exact operator, synchronizer, template and challenge supplied here. */
export interface PartyChallenge {
  preparationId: string;
  partyId: string;
  operator: string;
  synchronizerId: string;
  templateId: string;
  challenge: string;
  expiresAt: string;
}

/** The Ping arguments that the wallet submits and the venue verifies for this challenge. */
export function pingArguments(partyId: string, operator: string, challenge: string) {
  return { initiator: partyId, responder: operator, id: challenge };
}

/** The body of `POST /v1/onboardings/:id/party/submit`. Omit the signature only to retry a saved one. */
export const PartySubmission = Type.Object(
  {
    preparationId,
    signature: Type.Optional(nonBlank(100)),
  },
  { additionalProperties: false },
);
export type PartySubmission = Static<typeof PartySubmission>;

/** The external party's topology, exactly as the participant generated it for the wallet's key. */
export interface PartyTopology {
  partyId: string;
  publicKey: string;
  publicKeyFingerprint: string;
  /** Base64 of the 34-byte SHA-256 multihash that the wallet signs. */
  multiHash: string;
  topologyTransactions: string[];
  participantId: string;
  synchronizerId: string;
}

export type PartyStatus = 'PREPARED' | 'SUBMITTING' | 'CONFIRMED' | 'REJECTED' | 'CONFLICT' | 'UNRESOLVED';

export interface PartyPreparation extends PartyTopology {
  preparationId: string;
  /** An unsigned preparation expires at this instant. */
  expiresAt: string;
  status: PartyStatus;
}

/**
 * Returns the milliseconds until expiry, measured from `now` in Unix milliseconds.
 * Zero means the preparation has just expired. An invalid expiry returns `NaN`.
 */
export function preparationTimeRemaining(expiresAt: string, now: number): number {
  return Date.parse(expiresAt) - now;
}

/** A proof is usable only while its deadline is valid and still in the future. */
export function isPreparationExpired(expiresAt: string, now = Date.now()): boolean {
  return !(preparationTimeRemaining(expiresAt, now) > 0);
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
export function registrationPartyHint(onboarding: Onboarding): string {
  return onboarding.review?.partyHint ?? onboarding.suggestedPartyHint;
}

/** Codes the DEX uses to distinguish failures that share an HTTP status. */
export type ProblemCode =
  | 'INVALID_REQUEST'
  | 'UNKNOWN_ONBOARDING_POOL'
  | 'INVALID_PARTY_KEY'
  | 'INVALID_PREPARATION_SIGNATURE'
  | 'PARTY_ALREADY_EXISTS'
  | 'PARTY_ALREADY_LINKED'
  | 'PARTY_ALLOCATION_REJECTED'
  | 'PARTY_ALLOCATION_UNCONFIRMED'
  | 'PARTY_CHALLENGE_EXPIRED'
  | 'PARTY_CHALLENGE_REPLACED'
  | 'PARTY_PACKAGES_MISSING'
  | 'PARTY_PROOF_HISTORY_UNAVAILABLE'
  | 'PARTY_PROOF_PACKAGE_UNAVAILABLE'
  | 'PARTY_PROOF_PENDING'
  | 'PARTY_TOPOLOGY_CHANGED'
  | 'PARTY_UNREACHABLE'
  | 'ISSUANCE_HISTORY_UNAVAILABLE'
  | 'REVIEW_AUTHORITY_CHANGED';

/** The `application/problem+json` body of an error response. Clients may receive codes from a newer server. */
export interface ProblemDetails<Code extends string = ProblemCode> {
  status: number;
  title?: string;
  detail?: string;
  /** Separates failures that share an HTTP status, such as `PARTY_ALREADY_EXISTS`. */
  code?: Code;
}
