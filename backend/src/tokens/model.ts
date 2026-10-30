import type { StaticDecode } from 'typebox';
import type { PartyPreparation } from '../onboarding/model.js';
import { InvalidRequest } from '../platform/errors.js';
import { onlyWhitespace, strictBase64 } from '../platform/request.js';
import { storedInt, storedObject, storedText } from '../platform/stored.js';
import { epochNanos, NANOS_PER_SECOND } from '../platform/time.js';

/** Identifies an instrument by its administrator and the administrator's instrument ID. */
export const Instrument = storedObject({ admin: storedText, id: storedText });
export type Instrument = StaticDecode<typeof Instrument>;

export function sameInstrument(left: Instrument, right: Instrument): boolean {
  return left.admin === right.admin && left.id === right.id;
}

/** Keep getTime-dependent wallet submissions within the local synchronizer's time tolerance. */
export const SIGNING_WINDOW_NANOS = 45n * NANOS_PER_SECOND;

/** The opaque transaction stays in the backend; the wallet signs the participant's hash. */
export const SigningPayload = storedObject({
  preparedTransaction: storedText,
  preparedTransactionHash: storedText,
  hashingSchemeVersion: storedInt,
  partyId: storedText,
  publicKeyFingerprint: storedText,
  expiresAt: storedText,
});
export type SigningPayload = StaticDecode<typeof SigningPayload>;

/** The public signing fields; prepared transaction bytes remain in the backend. */
export interface PublicSigningFields extends Omit<SigningPayload, 'preparedTransaction'> {
  readonly hashEncoding: string;
}

/**
 * A registered instrument with its display symbol and decimals. Different administrators may
 * use the same symbol or instrument ID.
 */
export interface RegisteredInstrument extends Instrument {
  readonly symbol: string;
  readonly decimals: number;
}

/** Lists all registered instruments. */
export interface InstrumentCatalog {
  instruments(): Promise<readonly RegisteredInstrument[]>;
}

export interface Amount {
  readonly instrument: Instrument;
  readonly symbol: string;
  readonly decimals: number;
  readonly amount: string;
}

export interface Balance extends Omit<Amount, 'amount'> {
  readonly available: string;
  readonly locked: string;
  readonly total: string;
}

/** GET /v1/balances: balances for registered instruments at one ledger offset. */
export interface Balances {
  readonly balances: readonly Balance[];
  readonly asOfOffset: bigint;
}

/** The test-token issuer's registry and faucet that the bootstrap configured. */
export interface Registry {
  readonly issuerPartyId: string;
  readonly rulesId: string;
  readonly packageId: string;
  readonly faucetFactoryId: string;
  readonly rulesCreatedEventBlob: string;
  readonly synchronizerId: string;
}

/** A development instrument and its suggested claim amount. */
export interface TestToken extends Pick<RegisteredInstrument, 'symbol' | 'decimals'> {
  readonly instrumentId: string;
  readonly initialClaimAmount: string;
}

/** An onboarded trader's Ledger API user and confirmed external party. */
export interface Signer {
  readonly userId: string;
  readonly party: PartyPreparation;
}

export const FAUCET_STATUSES = ['AVAILABLE', 'PREPARED', 'SUBMITTING', 'UNRESOLVED', 'COMPLETED'] as const;
export const GRANT_STATUSES = ['PENDING', 'SUBMITTING', 'UNRESOLVED', 'CONFIRMED'] as const;
export type FaucetStatus = (typeof FAUCET_STATUSES)[number];
export type GrantStatus = (typeof GRANT_STATUSES)[number];

export interface FaucetResult {
  readonly status: FaucetStatus;
  readonly updateId: string | null;
  readonly errorCode: string | null;
  readonly error: string | null;
}

export interface FaucetStatusResult extends FaucetResult {
  readonly claimId: string | null;
  readonly preparationId: string | null;
  readonly amounts: readonly Amount[];
  readonly tokens: readonly RegisteredInstrument[];
}

export interface ClaimAmount {
  readonly instrument: Instrument;
  readonly amount: string;
}

export interface FaucetRequest {
  readonly amounts: readonly ClaimAmount[];
}

/** The prepared claim's public signing fields and token amounts. */
export interface Preparation extends PublicSigningFields {
  readonly preparationId: string;
  readonly amounts: readonly Amount[];
}

export interface Submission {
  readonly preparationId: string;
  readonly signature: string;
}

/** The participant's preparation of a claim; only the backend keeps its transaction bytes. */
export type Prepared = Pick<
  SigningPayload,
  'preparedTransaction' | 'preparedTransactionHash' | 'hashingSchemeVersion' | 'expiresAt'
>;

export interface Confirmation {
  readonly contractId: string;
  readonly updateId: string;
}

/**
 * One development claim. The grant is the operator's command that offers the requested tokens;
 * the claim is the trader's signed transaction that mints it.
 */
export interface Claim extends FaucetResult {
  readonly accountId: string;
  readonly amounts: readonly Amount[];
  readonly signature: string | null;
  readonly grantId: string;
  readonly grantCommandId: string;
  readonly grantCid: string | null;
  readonly grantBeginOffset: bigint | null;
  readonly grantStatus: GrantStatus;
  readonly preparationId: string | null;
  readonly prepared: Prepared | null;
  readonly claimBeginOffset: bigint | null;
}

/** Every venue preparation encodes its hash in Base64. */
export const HASH_ENCODING = 'base64';
/** A prepared transaction hash is a SHA-256 digest. */
export const HASH_BYTES = 32;
/** DER ECDSA and raw Ed25519 signatures, with room for longer encodings. */
const MIN_SIGNATURE_BYTES = 32;
const MAX_SIGNATURE_BYTES = 144;

/** Prepared transaction and signer fields, without the hashing scheme version. */
export type WalletPreparation = Omit<SigningPayload, 'hashingSchemeVersion'>;

/**
 * Checks the participant's preparation for `party`, including signing fields and expiry.
 * Failure indicates a participant or venue defect.
 */
export function requireSignable(signing: WalletPreparation, party: string, now: bigint): void {
  const hash = strictBase64(signing.preparedTransactionHash);
  if (!hash) throw new InvalidRequest('Invalid prepared transaction hash');
  if (
    party !== signing.partyId ||
    onlyWhitespace(signing.preparedTransaction) ||
    onlyWhitespace(signing.publicKeyFingerprint) ||
    hash.length !== HASH_BYTES ||
    epochNanos(signing.expiresAt) <= now
  ) {
    throw new Error('Invalid prepared transaction');
  }
}

/**
 * Checks strict Base64 encoding and signature length. The backend wallet workflow verifies new
 * signatures against the onboarded key before claiming submission work.
 */
export function requireSignatureEncoding(signature: string): void {
  const bytes = strictBase64(signature);
  if (!bytes) throw new InvalidRequest('Invalid signature encoding');
  if (bytes.length < MIN_SIGNATURE_BYTES || bytes.length > MAX_SIGNATURE_BYTES) {
    throw new InvalidRequest('Invalid signature length');
  }
}

/** The public status; a grant in flight shows as the claim's own submission states. */
export function claimResult(claim: Claim): FaucetResult {
  const status =
    claim.grantStatus === 'SUBMITTING'
      ? 'SUBMITTING'
      : claim.grantStatus === 'UNRESOLVED'
        ? 'UNRESOLVED'
        : claim.status;
  return { status, updateId: claim.updateId, errorCode: claim.errorCode, error: claim.error };
}

export function submittingAt(claim: Claim, offset: bigint): Claim {
  return { ...claim, claimBeginOffset: offset, status: 'SUBMITTING', updateId: null, errorCode: null, error: null };
}

export function claimPreparation(claim: Claim, signer: Signer): Preparation {
  if (claim.preparationId === null || claim.prepared === null) throw new Error('A prepared claim has no preparation');
  return {
    preparationId: claim.preparationId,
    preparedTransactionHash: claim.prepared.preparedTransactionHash,
    hashEncoding: HASH_ENCODING,
    hashingSchemeVersion: claim.prepared.hashingSchemeVersion,
    partyId: signer.party.partyId,
    publicKeyFingerprint: signer.party.publicKeyFingerprint,
    expiresAt: claim.prepared.expiresAt,
    amounts: claim.amounts,
  };
}

export function tokenAmount(token: TestToken, issuer: string): Amount {
  return {
    instrument: { admin: issuer, id: token.instrumentId },
    symbol: token.symbol,
    decimals: token.decimals,
    amount: token.initialClaimAmount,
  };
}
