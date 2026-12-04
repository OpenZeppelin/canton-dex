/**
 * The HTTP API's request and response shapes, declared once for the backend, the client and the web app.
 * Request bodies are schemas: the backend validates with them and the web app checks its forms against
 * them. IDs, party identifiers, contract IDs and keys are opaque strings; timestamps are ISO-8601.
 */
import { Type, type Static } from '@sinclair/typebox';

const createNonBlank = (maxLength: number) => Type.String({ maxLength, pattern: '\\S' });

export type Role = 'TRADER' | 'OPERATOR';

/** `partyId` is null until the trader has a verified party. */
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

/** The name part of a party identifier, such as `dex_acme`. */
export const PartyHint = Type.String({ pattern: '^dex_[a-z0-9][a-z0-9_]*$', maxLength: 64 });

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

/** The body of `POST /v1/onboardings/:id/party/prepare`: base64 DER SubjectPublicKeyInfo, Ed25519 or secp256k1. */
export const PartyKey = Type.Object({ publicKey: createNonBlank(200) }, { additionalProperties: false });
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
export function createPingArguments(partyId: string, operator: string, challenge: string) {
  return { initiator: partyId, responder: operator, id: challenge };
}

/** The body of `POST /v1/onboardings/:id/party/submit`. Omit the signature only to retry a saved one. */
export const PartySubmission = Type.Object(
  {
    preparationId,
    signature: Type.Optional(createNonBlank(100)),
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

/**
 * Why Canton refused the first allocation of a party, when the trader has to act before trying again.
 * The `registration_block` check in `app/backend/db/schema.sql` lists the same codes.
 */
export const PARTY_REGISTRATION_BLOCKS = [
  'PARTY_ALLOCATION_LIMIT',
  'PARTY_ALLOCATION_DENIED',
  'PARTY_SESSION_EXPIRED',
] as const;
export type PartyRegistrationBlock = (typeof PARTY_REGISTRATION_BLOCKS)[number];

export function isPartyRegistrationBlock(code: unknown): code is PartyRegistrationBlock {
  return PARTY_REGISTRATION_BLOCKS.some((block) => block === code);
}

export interface PartyPreparation extends PartyTopology {
  preparationId: string;
  /** An unsigned preparation expires at this instant. */
  expiresAt: string;
  status: PartyStatus;
  registrationBlock?: PartyRegistrationBlock;
}

/**
 * Returns the milliseconds until expiry, measured from `now` in Unix milliseconds.
 * Zero means the preparation has just expired. An invalid expiry returns `NaN`.
 */
export function getPreparationTimeRemaining(expiresAt: string, now: number): number {
  return Date.parse(expiresAt) - now;
}

/** A proof is usable only while its deadline is valid and still in the future. */
export function isPreparationExpired(expiresAt: string, now = Date.now()): boolean {
  return !(getPreparationTimeRemaining(expiresAt, now) > 0);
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

/** A token amount as decimal text. A Daml `Decimal` has more digits than a JavaScript number can hold. */
const DECIMAL = /^(?:0|[1-9]\d{0,27})(?:\.\d{1,10})?$/;

/** The amount as integer units of 10^-10, for exact comparison and addition. */
export function decimalToUnits(amount: string): bigint {
  const [whole = '', fraction = ''] = amount.split('.');
  return BigInt(whole + fraction.padEnd(10, '0'));
}

export function unitsToDecimal(units: bigint): string {
  const digits = String(units).padStart(11, '0');
  return `${digits.slice(0, -10)}.${digits.slice(-10)}`.replace(/\.?0+$/, '');
}

export const TokenAmount = Type.Object(
  { instrumentId: createNonBlank(100), amount: Type.String({ pattern: DECIMAL.source }) },
  { additionalProperties: false },
);
export type TokenAmount = Static<typeof TokenAmount>;

/** The amounts as one line of text, such as `10 BASE, 2.5 QUOTE`. */
export function formatAmounts(amounts: readonly TokenAmount[]): string {
  return amounts.map(({ amount, instrumentId }) => `${amount} ${instrumentId}`).join(', ');
}

/** An instrument the test faucet hands out, with the amount a claim suggests and the most one claim may carry. */
export interface FaucetInstrument {
  instrumentId: string;
  decimals: number;
  defaultAmount: string;
  maxAmount: string;
}

/** Whether the faucet grants this amount: decimal text that is positive, at most the instrument's maximum and within its precision. */
export function isGrantable({ decimals, maxAmount }: FaucetInstrument, amount: string): boolean {
  if (!DECIMAL.test(amount)) return false;
  const units = decimalToUnits(amount);
  return units > 0n && units <= decimalToUnits(maxAmount) && units % 10n ** BigInt(10 - decimals) === 0n;
}

/** The body of `POST /v1/faucet/claims`: grantable amounts of distinct instruments. */
export const FaucetRequest = Type.Object(
  { amounts: Type.Array(TokenAmount, { minItems: 1, maxItems: 20 }) },
  { additionalProperties: false },
);
export type FaucetRequest = Static<typeof FaucetRequest>;

/** The scheme the participant hashes a prepared transaction with. A wallet recomputes the hash with it before signing. */
export const PREPARED_TRANSACTION_HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V3';

/** A granted claim, prepared for the trader's wallet. */
export interface FaucetPreparation {
  grantId: string;
  amounts: TokenAmount[];
  /** Base64 of the prepared transaction. The wallet checks that it is this claim and recomputes its hash. */
  preparedTransaction: string;
  /** Base64 of the 32-byte hash of the prepared transaction, which the wallet signs. */
  hash: string;
  /** The claim cannot be submitted after this instant. */
  expiresAt: string;
}

/** A grant issued for a CIP-0103 wallet, with what the wallet needs to claim it: the grant contract and the registry to disclose. */
export interface WalletFaucetGrant {
  grantId: string;
  amounts: TokenAmount[];
  partyId: string;
  synchronizerId: string;
  grantContractId: string;
  grantTemplateId: string;
  registry: { templateId: string; contractId: string; createdEventBlob: string };
}

/** The body of `POST /v1/faucet/claims/submit`. */
export const FaucetSubmission = Type.Object(
  { grantId: Type.String({ format: 'uuid' }), signature: createNonBlank(100) },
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
  | PartyRegistrationBlock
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
