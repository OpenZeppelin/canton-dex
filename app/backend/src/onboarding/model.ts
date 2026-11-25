import { HttpError } from '../platform/errors.js';
import { bool, enumeration, list, long } from '../platform/request.js';
import { present, storedObject, storedText } from '../platform/stored.js';
import type { PartyTopology } from '../canton/external-parties.js';

export const DOCUMENT_CATEGORIES = ['IDENTITY', 'ADDRESS', 'OTHER'] as const;
export const DECISIONS = ['APPROVED', 'REJECTED'] as const;
export type Decision = (typeof DECISIONS)[number];

/** Metadata of a simulated document; the API does not receive file contents. */
export interface OnboardingDocument {
  readonly id: string;
  readonly category: (typeof DOCUMENT_CATEGORIES)[number];
  readonly fileName: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly simulated: boolean;
}

export interface OnboardingApplication {
  readonly legalName: string;
  readonly countryCode: string;
  readonly documentReferences: readonly string[];
  readonly documents: readonly OnboardingDocument[];
}

function storedDocument(value: unknown): OnboardingDocument {
  const fields = storedObject(value, ['id', 'category', 'fileName', 'mediaType', 'sizeBytes', 'simulated']);
  return {
    id: storedText(fields.id),
    category: present(enumeration(fields.category, DOCUMENT_CATEGORIES), 'enum constant'),
    fileName: storedText(fields.fileName),
    mediaType: storedText(fields.mediaType),
    sizeBytes: Number(present(long(fields.sizeBytes), 'sizeBytes')),
    simulated: present(bool(fields.simulated), 'boolean'),
  };
}

/**
 * Reads a stored application without the request limits, so historical records stay readable.
 * Missing or null lists read as empty; use it with `stored`.
 */
export function storedApplication(value: unknown): OnboardingApplication {
  const fields = storedObject(value, ['legalName', 'countryCode']);
  return {
    legalName: storedText(fields.legalName),
    countryCode: storedText(fields.countryCode),
    documentReferences: list(fields.documentReferences, storedText) ?? [],
    documents: list(fields.documents, storedDocument) ?? [],
  };
}

export interface ReviewDecision {
  readonly decision: Decision;
  readonly approvedPoolIds: readonly string[];
  readonly partyHint: string | null;
}

export interface Review extends ReviewDecision {
  readonly reviewedBy: string;
  readonly reviewedAt: string;
}

export interface PartyPreparation extends PartyTopology {
  readonly preparationId: string;
  readonly expiresAt: string;
  readonly confirmed: boolean;
  readonly status: 'PREPARED' | 'SUBMITTING' | 'CONFIRMED' | 'REJECTED' | 'CONFLICT' | 'UNRESOLVED';
}

export interface LedgerStep {
  readonly key: string;
  readonly commandId: string;
  readonly status: 'CONFIRMED';
  readonly contractId: string;
  readonly updateId: string;
  readonly issuer: string;
}

/** The onboarding record returned by the API. */
export interface Onboarding {
  readonly id: string;
  readonly accountId: string;
  readonly application: OnboardingApplication;
  readonly status: 'AWAITING_REVIEW_AND_PARTY' | 'AWAITING_REVIEW' | 'REJECTED' | 'AWAITING_PARTY'
    | 'PARTY_SUBMITTING' | 'PARTY_REJECTED' | 'PARTY_CONFLICT' | 'PARTY_UNRESOLVED'
    | 'LEDGER_PENDING' | 'LEDGER_SUBMITTING' | 'LEDGER_UNRESOLVED' | 'COMPLETED';
  readonly kycResult: 'PASS';
  readonly partyMode: 'external';
  readonly createdAt: string;
  readonly review: Review | null;
  readonly party: PartyPreparation | null;
  readonly ledgerSteps: readonly LedgerStep[];
  readonly suggestedPartyHint: string;
}

const PARTY_HINT = /^dex_[a-z0-9][a-z0-9_]{0,59}$/;
const MAX_HINT_LENGTH = 64;

/**
 * Requires pools for approval and forbids pools or a party hint on rejection. Checks the syntax of
 * a supplied approval hint; the store checks pool eligibility when it saves the review.
 */
export function validateReview({ decision, approvedPoolIds, partyHint }: ReviewDecision): void {
  if (decision === 'REJECTED' && (approvedPoolIds.length > 0 || partyHint !== null)) {
    throw new HttpError(400, 'Rejection cannot include pools or a partyHint', 'INVALID_ONBOARDING_REVIEW');
  }
  if (decision === 'APPROVED' && approvedPoolIds.length === 0) {
    throw new HttpError(400, 'Approval requires at least one eligible pool', 'INVALID_ONBOARDING_REVIEW');
  }
  if (partyHint !== null && !PARTY_HINT.test(partyHint)) {
    throw new HttpError(
      400,
      'Party hint must start with dex_ and contain a name using lowercase letters, digits and underscores (64 characters maximum)',
      'INVALID_PARTY_HINT',
    );
  }
}

/** An ASCII party hint suggested from the legal name, within the approved hint syntax. */
export function suggestHint(name: string): string {
  const hint = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `dex_${hint || 'trader'}`.slice(0, MAX_HINT_LENGTH);
}
