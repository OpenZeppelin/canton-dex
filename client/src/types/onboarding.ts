/**
 * Onboarding requests and responses.
 *
 * These compile-time API types do not validate responses at runtime. The
 * backend validates request fields.
 *
 * UUIDs, party identifiers, contract IDs and keys stay opaque strings.
 * Timestamps stay ISO-8601 strings, never `Date`.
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

/**
 * The account's party registration mode.
 *
 * `external` is a party the trader owns, registered from a key they hold and a
 * signature they produced. `participant-test` is the historical mode, where the
 * participant already held the party; the backend still reads those rows and
 * never creates new ones.
 */
export type PartyMode = 'external' | 'participant-test';

/** Supporting document category. The backend accepts only these values. */
export type DocumentCategory = 'IDENTITY' | 'ADDRESS' | 'OTHER';

/**
 * Metadata for one supporting document.
 *
 * `simulated` is always true. The API accepts metadata without uploading file
 * contents. The entry describes a document the venue would ask for.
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
 * Application details supplied by the trader.
 *
 * New applications use `documents`. The backend also accepts the legacy
 * `documentReferences` field used by older rows and the demo.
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
  /** The party hint approved by the operator. Null on a rejection. */
  partyHint: string | null;
}

/**
 * The external party being registered for this onboarding.
 *
 * No private key appears here or anywhere else in this client. `multiHash` is
 * supplied to the trader's signer, which applies the key's signing algorithm.
 */
export interface PartyPreparation {
  preparationId: string;
  partyId: string;
  confirmed: boolean;
  /** Base64 canonical DER SPKI, Ed25519 or secp256k1. */
  publicKey: string | null;
  publicKeyFingerprint: string | null;
  /** Base64 of the original 34-byte SHA-256 multihash supplied to the signer. */
  multiHash: string | null;
  synchronizerId: string | null;
  status: PartyStatus;
  /** The participant that hosts the external party. */
  participantId: string | null;
  /**
   * The original participant-generated topology transactions, base64 encoded.
   * The current wallet flow signs `multiHash` without inspecting these
   * transactions.
   */
  topologyTransactions: readonly string[];
}

export interface Onboarding {
  id: string;
  accountId: string;
  application: OnboardingApplication;
  status: OnboardingStatus;
  partyMode: PartyMode;
  createdAt: string;
  /** Null until an operator reviews the request. */
  review: OnboardingReview | null;
  /** Null until the trader prepares their party. */
  party: PartyPreparation | null;
  /**
   * New external onboardings have no ledger steps until review approval and
   * confirmed party registration.
   */
  ledgerSteps: LedgerStep[];
  /** The backend proposes dex_<normalized legal name>; edits must keep the dex_ prefix. */
  suggestedPartyHint: string;
}

/**
 * An operator's decision.
 *
 * An approval requires at least one registered pool and a party hint; a
 * rejection carries no pools and no hint. The hint is the name component of
 * the ledger's full party identifier.
 */
export interface ReviewDecisionInput {
  decision: ReviewDecisionValue;
  approvedPoolIds: string[];
  partyHint: string | null;
}

/**
 * The public key held by the trader's signer.
 *
 * The venue infers the algorithm from the key and accepts Ed25519 or secp256k1.
 * The algorithm does not need a separate field.
 */
export interface PartyPreparationInput {
  /** Base64 canonical DER X.509 SubjectPublicKeyInfo. */
  publicKey: string;
}

/**
 * The trader's signature for a party preparation.
 *
 * Ed25519 signs the preparation's multihash bytes directly and returns a raw
 * 64-byte signature. secp256k1 signs their SHA-256 digest and returns an ASN.1
 * DER ECDSA signature. Both signatures are base64 encoded.
 */
export interface PartySubmissionInput {
  preparationId: string;
  /** Base64 signature over the preparation's multihash. */
  signature: string;
}
