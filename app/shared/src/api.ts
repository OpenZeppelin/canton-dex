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
  baseSymbol: string;
  quoteSymbol: string;
  /** True for a trader with an active grant or an operator with an active delegation covering the pool. */
  hasPoolAccess: boolean;
  /** Quote units per base unit, or null when the current pool state is unavailable. */
  spotPrice: string | null;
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

/** A token amount as decimal text. A Daml `Decimal` has more digits than a JavaScript number can hold. */
export const DAML_DECIMAL_PLACES = 10;
const DECIMAL_DIGITS = String.raw`(?:0|[1-9]\d{0,27})(?:\.\d{1,${DAML_DECIMAL_PLACES}})?`;
const DECIMAL = new RegExp(`^${DECIMAL_DIGITS}$`);
const POSITIVE_DECIMAL = new RegExp(String.raw`^(?!0(?:\.0+)?$)${DECIMAL_DIGITS}$`);

export function isPositiveDecimal(amount: string): boolean {
  return POSITIVE_DECIMAL.test(amount);
}

const UUID_LENGTH = 36;
const depositRequestId = Type.String({ format: 'uuid', minLength: UUID_LENGTH, maxLength: UUID_LENGTH });
export const DepositRequestPath = Type.Object({
  requestId: depositRequestId,
});
export type DepositRequestPath = Static<typeof DepositRequestPath>;

export const DepositRequestListQuery = Type.Object(
  {
    cursor: Type.Optional(depositRequestId),
    search: Type.Optional(Type.String({ maxLength: 500, pattern: String.raw`^[^\u0000]*$` })),
  },
  { additionalProperties: false },
);
export type DepositRequestListQuery = Static<typeof DepositRequestListQuery>;

const depositAmount = Type.String({ pattern: POSITIVE_DECIMAL.source });
export const DepositRequestInput = Type.Object(
  { poolId: nonBlank(500), baseAmount: depositAmount, quoteAmount: depositAmount },
  { additionalProperties: false },
);
export type DepositRequestInput = Static<typeof DepositRequestInput>;

/** Identifies equivalent deposit terms across retries, including amounts with different trailing zeros. */
export function depositTermsKey({ poolId, baseAmount, quoteAmount }: DepositRequestInput): string {
  return JSON.stringify([poolId, String(decimalToUnits(baseAmount)), String(decimalToUnits(quoteAmount))]);
}

export interface DepositRequest extends DepositRequestInput {
  requestId: string;
  traderAccountId: string;
  createdAt: string;
}

export interface DepositRequestPage {
  items: DepositRequest[];
  /** Pass to the next list call with the same search to read older requests. */
  nextCursor: string | null;
  /** Current delegated pools, including their display names and asset symbols. */
  pools: PoolSummary[];
}

/** The amount as integer units of 10^-10, for exact comparison and addition. */
export function decimalToUnits(amount: string): bigint {
  const [whole = '', fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(DAML_DECIMAL_PLACES, '0'));
}

export function unitsToDecimal(units: bigint, decimalPlaces = DAML_DECIMAL_PLACES): string {
  if (decimalPlaces === 0) return String(units);
  const digits = String(units).padStart(decimalPlaces + 1, '0');
  return `${digits.slice(0, -decimalPlaces)}.${digits.slice(-decimalPlaces)}`.replace(/\.?0+$/, '');
}

export const TokenAmount = Type.Object(
  { instrumentId: nonBlank(100), amount: Type.String({ pattern: DECIMAL.source }) },
  { additionalProperties: false },
);
export type TokenAmount = Static<typeof TokenAmount>;

/** An instrument the test faucet hands out, with the amount a claim suggests and the most one claim may carry. */
export interface FaucetInstrument {
  instrumentId: string;
  decimals: number;
  defaultAmount: string;
  maxAmount: string;
}

/** Whether the faucet grants this amount: decimal text that is positive, at most the instrument's maximum and within its precision. */
export function isGrantable({ decimals, maxAmount }: FaucetInstrument, amount: string): boolean {
  if (!isPositiveDecimal(amount)) return false;
  const units = decimalToUnits(amount);
  return units <= decimalToUnits(maxAmount) && units % 10n ** BigInt(DAML_DECIMAL_PLACES - decimals) === 0n;
}

/** The body of `POST /v1/faucet/claims`: grantable amounts of distinct instruments. */
export const FaucetRequest = Type.Object(
  { amounts: Type.Array(TokenAmount, { minItems: 1, maxItems: 20 }) },
  { additionalProperties: false },
);
export type FaucetRequest = Static<typeof FaucetRequest>;

/** A granted claim, prepared for the trader's wallet. */
export interface FaucetPreparation {
  grantId: string;
  amounts: TokenAmount[];
  /** Base64 of the 32-byte hash of the prepared transaction, which the wallet signs. */
  hash: string;
  /** The claim cannot be submitted after this instant. */
  expiresAt: string;
}

/** The body of `POST /v1/faucet/claims/submit`. */
export const FaucetSubmission = Type.Object(
  { grantId: Type.String({ format: 'uuid' }), signature: nonBlank(100) },
  { additionalProperties: false },
);
export type FaucetSubmission = Static<typeof FaucetSubmission>;

/** A completed claim, as its on-ledger receipt records it. */
export type FaucetClaim = Pick<FaucetPreparation, 'grantId' | 'amounts'>;

/** What a party holds of one instrument. Locked holdings are committed to a pending settlement. */
export interface Balance {
  admin: string;
  instrumentId: string;
  available: string;
  locked: string;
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
  | 'REVIEW_AUTHORITY_CHANGED'
  | 'FAUCET_NOT_CONFIGURED'
  | 'PARTY_REQUIRED'
  | 'AMOUNT_NOT_GRANTED'
  | 'CLAIM_EXPIRED';

/** The `application/problem+json` body of an error response. Clients may receive codes from a newer server. */
export interface ProblemDetails<Code extends string = ProblemCode> {
  status: number;
  title?: string;
  detail?: string;
  /** Separates failures that share an HTTP status, such as `PARTY_ALREADY_EXISTS`. */
  code?: Code;
}
