import { CodedFailure, invalidBody, InvalidRequest } from '../platform/errors.js';
import { bool, enumeration, list, long, notBlank, object, text, uuid, type JsonObject } from '../platform/request.js';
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

export interface PartySubmission {
  readonly preparationId: string;
  readonly signature: string;
}

function boundedText(value: string | null, max: number): string {
  if (!notBlank(value) || value.length > max) throw invalidBody();
  return value;
}

function required<T>(value: T | null): T {
  if (value === null) throw invalidBody();
  return value;
}

function documentSize(value: unknown): bigint {
  const invalid = new CodedFailure(
    400,
    'INVALID_DOCUMENT_SIZE',
    `Document sizeBytes must be an integer between 0 and ${MAX_DOCUMENT_BYTES.toString()}`,
  );
  let size: bigint | null;
  try {
    size = long(value);
  } catch (error) {
    if (error instanceof InvalidRequest) throw invalid;
    throw error;
  }
  if (size === null || size < 0n || size > MAX_DOCUMENT_BYTES) throw invalid;
  return size;
}

function onboardingDocument(value: unknown): OnboardingDocument {
  const fields = required(object(value));
  const document = {
    id: uuid(fields.id),
    category: enumeration(fields.category, DOCUMENT_CATEGORIES),
    fileName: text(fields.fileName),
    mediaType: text(fields.mediaType),
    sizeBytes: documentSize(fields.sizeBytes),
    simulated: bool(fields.simulated),
  };
  if (document.simulated !== true) throw invalidBody();
  return {
    id: required(document.id),
    category: required(document.category),
    fileName: boundedText(document.fileName, 200),
    mediaType: boundedText(document.mediaType, 120),
    sizeBytes: Number(document.sizeBytes),
    simulated: true,
  };
}

/**
 * Parses POST /v1/onboardings: a legal name, an uppercase two-letter country code, and one to
 * ten simulated documents or historical references. Document IDs must be distinct.
 */
export function onboardingApplication(body: JsonObject): OnboardingApplication {
  const legalName = text(body.legalName);
  if (!notBlank(legalName)) throw new CodedFailure(400, 'INVALID_LEGAL_NAME', 'Legal name is required');
  if (legalName.length > 120)
    throw new CodedFailure(400, 'INVALID_LEGAL_NAME', 'Legal name must be at most 120 characters');
  const countryCode = text(body.countryCode);
  const references = list(body.documentReferences, text) ?? [];
  const documents = list(body.documents, (item) => (item === null ? null : onboardingDocument(item))) ?? [];
  const count = references.length + documents.length;
  const ids = new Set(documents.map((document) => document?.id));
  if (
    count < 1 ||
    count > MAX_DOCUMENTS ||
    ids.size !== documents.length ||
    countryCode === null ||
    !COUNTRY_CODE.test(countryCode)
  ) {
    throw invalidBody();
  }
  return {
    legalName,
    countryCode,
    documentReferences: references.map((reference) => boundedText(reference, 200)),
    documents: documents.map((document) => required(document)),
  };
}

export function reviewDecision(body: JsonObject): ReviewDecision {
  const decision = enumeration(body.decision, DECISIONS);
  const approvedPoolIds = list(body.approvedPoolIds, text);
  const partyHint = text(body.partyHint);
  if (approvedPoolIds === null || approvedPoolIds.length > MAX_APPROVED_POOLS) throw invalidBody();
  return {
    decision: required(decision),
    approvedPoolIds: approvedPoolIds.map((id) => {
      if (!notBlank(id)) throw invalidBody();
      return id;
    }),
    partyHint,
  };
}

export function partyKey(body: JsonObject): string {
  return boundedText(text(body.publicKey), 200);
}

export function partySubmission(body: JsonObject): PartySubmission {
  const preparationId = uuid(body.preparationId);
  const signature = text(body.signature);
  return { preparationId: required(preparationId), signature: boundedText(signature, 100) };
}
