/**
 * Onboarding requests and responses.
 *
 * These compile-time types do not validate responses at runtime; the backend
 * validates request fields. IDs, party identifiers, contract IDs and keys stay
 * opaque strings. Timestamps stay ISO-8601 strings, never `Date`.
 */

/** Derived by the backend from the review, the party binding and the ledger steps. */
export type OnboardingStatus =
  | 'AWAITING_REVIEW_AND_PARTY'
  | 'AWAITING_REVIEW'
  | 'AWAITING_PARTY'
  | 'REJECTED'
  | 'PARTY_SUBMITTING'
  | 'PARTY_UNRESOLVED'
  | 'PARTY_CONFLICT'
  | 'LEDGER_PENDING'
  | 'LEDGER_SUBMITTING'
  | 'LEDGER_UNRESOLVED'
  | 'COMPLETED';

export type LedgerStepStatus = 'PENDING' | 'SUBMITTING' | 'CONFIRMED' | 'UNRESOLVED';

/** External party registration status. */
export type PartyStatus = 'PREPARED' | 'SUBMITTING' | 'CONFIRMED' | 'UNRESOLVED' | 'CONFLICT';

export type ReviewDecisionValue = 'APPROVED' | 'REJECTED';

/** The trader registers an external party with their own key and signature. */
export type PartyMode = 'external';

/** Supporting document category. The backend accepts only these values. */
export type DocumentCategory = 'IDENTITY' | 'ADDRESS' | 'OTHER';

/**
 * Metadata for one supporting document that the venue would ask for. The API
 * receives no file contents, so `simulated` is always true.
 */
export interface OnboardingDocument {
  id: string;
  category: DocumentCategory;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  simulated: true;
}

/**
 * Application details from the trader. New applications use `documents`; the
 * backend also accepts the legacy `documentReferences` of older rows.
 */
export interface OnboardingApplicationInput {
  legalName: string;
  countryCode: string;
  documents?: OnboardingDocument[];
  documentReferences?: string[];
}

/** Stored application details. Both lists are present and non-null. */
export interface OnboardingApplication {
  legalName: string;
  countryCode: string;
  documents: OnboardingDocument[];
  documentReferences: string[];
}

export interface LedgerStep {
  /** `attestation`, or `access:<poolId>`. Opaque to this client. */
  key: string;
  commandId: string;
  status: LedgerStepStatus;
  /** Null until the step reaches `CONFIRMED`. */
  contractId: string | null;
  /** The ledger update that confirmed the step, once there is one. */
  updateId: string | null;
  /** The party that issued the contract, once the step confirms. */
  issuer: string | null;
}

export interface OnboardingReview {
  decision: ReviewDecisionValue;
  approvedPoolIds: string[];
  reviewedBy: string;
  reviewedAt: string;
  /** The party hint that the operator approved. Null on a rejection. */
  partyHint: string | null;
}

/**
 * The external party that this onboarding registers. No private key appears in
 * this client. The trader's signer signs `multiHash` with the key's algorithm.
 */
export interface PartyPreparation {
  preparationId: string;
  /** After this ISO timestamp, request a fresh preparation before signing. */
  expiresAt: string;
  partyId: string;
  confirmed: boolean;
  /** Base64 canonical DER SPKI, Ed25519 or secp256k1. */
  publicKey: string | null;
  publicKeyFingerprint: string | null;
  /** Base64 of the original 34-byte SHA-256 multihash for the signer. */
  multiHash: string | null;
  synchronizerId: string | null;
  status: PartyStatus;
  /** The participant that hosts the external party. */
  participantId: string | null;
  /**
   * The original participant-generated topology transactions, base64 encoded.
   * The wallet flow signs `multiHash` without inspecting them.
   */
  topologyTransactions: readonly string[];
}

/** The wallet's public signing key, encoded as base64 DER SubjectPublicKeyInfo. */
export interface PartyPreparationInput {
  publicKey: string;
}

/** The wallet's base64 signature over the named preparation's multihash. */
export interface PartySubmissionInput {
  preparationId: string;
  signature: string;
}

export interface Onboarding {
  id: string;
  accountId: string;
  application: OnboardingApplication;
  kycResult: 'PASS';
  status: OnboardingStatus;
  partyMode: PartyMode;
  createdAt: string;
  /** Null until an operator reviews the request. */
  review: OnboardingReview | null;
  /** Null until the trader prepares their party. */
  party: PartyPreparation | null;
  /** Empty until review approval and confirmed party registration. */
  ledgerSteps: LedgerStep[];
  /** The backend proposes dex_<normalized legal name>; edits must keep the dex_ prefix. */
  suggestedPartyHint: string;
}

/**
 * An operator's decision. An approval requires at least one pool that the
 * operator manages. A rejection carries no pools and no hint. The hint is the
 * name part of the ledger's full party identifier.
 */
export interface ReviewDecisionInput {
  decision: ReviewDecisionValue;
  approvedPoolIds: string[];
  partyHint?: string | null;
}
