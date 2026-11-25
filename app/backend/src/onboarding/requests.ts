import { HttpError, InvalidRequest } from '../platform/errors.js';
import { bool, enumeration, list, long, notBlank, object, text, uuid } from '../platform/request.js';
import {
  DECISIONS,
  DOCUMENT_CATEGORIES,
  type OnboardingApplication,
  type OnboardingDocument,
  type ReviewDecision,
} from './model.js';

const MAX_DOCUMENTS = 10;
const MAX_DOCUMENT_BYTES = 10_485_760n;
const MAX_APPROVED_POOLS = 20;
const COUNTRY_CODE = /^[A-Z]{2}$/;

function required<T>(value: T | null): T {
  if (value === null) throw new InvalidRequest();
  return value;
}

function boundedText(value: string | null, max = Infinity): string {
  if (!notBlank(value) || value.length > max) throw new InvalidRequest();
  return value;
}

/** Reads an integer size between 0 and the document limit; other values cause INVALID_DOCUMENT_SIZE. */
function documentSize(value: unknown): number {
  let size: bigint | null = null;
  try {
    size = long(value);
  } catch (error) {
    if (!(error instanceof InvalidRequest)) throw error;
  }
  if (size === null || size < 0n || size > MAX_DOCUMENT_BYTES) {
    const detail = `Document sizeBytes must be an integer between 0 and ${MAX_DOCUMENT_BYTES.toString()}`;
    throw new HttpError(400, detail, 'INVALID_DOCUMENT_SIZE');
  }
  return Number(size);
}

function onboardingDocument(value: unknown): OnboardingDocument {
  const fields = required(object(value));
  const id = uuid(fields.id);
  const category = enumeration(fields.category, DOCUMENT_CATEGORIES);
  const fileName = text(fields.fileName);
  const mediaType = text(fields.mediaType);
  const sizeBytes = documentSize(fields.sizeBytes);
  if (bool(fields.simulated) !== true) throw new InvalidRequest();
  return {
    id: required(id),
    category: required(category),
    fileName: boundedText(fileName, 200),
    mediaType: boundedText(mediaType, 120),
    sizeBytes,
    simulated: true,
  };
}

/**
 * Parses an application: a legal name, an uppercase two-letter country code, and one to ten
 * simulated documents or historical references. Document IDs must be distinct.
 */
export function onboardingApplication(body: unknown): OnboardingApplication {
  const fields = required(object(body));
  const legalName = text(fields.legalName);
  if (!notBlank(legalName)) throw new HttpError(400, 'Legal name is required', 'INVALID_LEGAL_NAME');
  if (legalName.length > 120) {
    throw new HttpError(400, 'Legal name must be at most 120 characters', 'INVALID_LEGAL_NAME');
  }
  const countryCode = text(fields.countryCode);
  const references = list(fields.documentReferences, text) ?? [];
  const documents = list(fields.documents, (item) => (item === null ? null : onboardingDocument(item))) ?? [];
  const count = references.length + documents.length;
  const ids = new Set(documents.map((document) => document?.id));
  if (
    count < 1 ||
    count > MAX_DOCUMENTS ||
    ids.size !== documents.length ||
    countryCode === null ||
    !COUNTRY_CODE.test(countryCode)
  ) {
    throw new InvalidRequest();
  }
  return {
    legalName,
    countryCode,
    documentReferences: references.map((reference) => boundedText(reference, 200)),
    documents: documents.map((document) => required(document)),
  };
}

/**
 * Requires a decision and a list of at most 20 pool IDs, with an optional party hint.
 * The store checks whether the decision, pools and optional party hint are allowed together.
 */
export function reviewDecision(body: unknown): ReviewDecision {
  const fields = required(object(body));
  const decision = enumeration(fields.decision, DECISIONS);
  const approvedPoolIds = list(fields.approvedPoolIds, text);
  const partyHint = text(fields.partyHint);
  if (approvedPoolIds === null || approvedPoolIds.length > MAX_APPROVED_POOLS) throw new InvalidRequest();
  return {
    decision: required(decision),
    approvedPoolIds: approvedPoolIds.map((id) => boundedText(id)),
    partyHint,
  };
}

/** Reads the wallet's base64 public key. The ledger adapter checks its encoding and algorithm. */
export function partyKey(body: unknown): string {
  const { publicKey } = required(object(body));
  return boundedText(typeof publicKey === 'string' ? publicKey : null, 200);
}

/** Reads a signed preparation, or its ID alone when retrying a saved submission. */
export function partySubmission(body: unknown) {
  const { preparationId, signature } = required(object(body));
  const id = required(uuid(preparationId));
  if (signature === undefined) return { preparationId: id };
  return { preparationId: id, signature: boundedText(typeof signature === 'string' ? signature : null, 100) };
}
