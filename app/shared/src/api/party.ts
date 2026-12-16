import { Type, type Static } from '@sinclair/typebox';
import { createNonBlank } from './helpers.js';

/** The active Canton Ledger API user that the approved trader's Gateway session must match. */
export interface WalletUser {
  userId: string;
}

/** The name part of a party identifier, such as `dex_acme`. */
export const PartyHint = Type.String({ pattern: '^dex_[a-z0-9][a-z0-9_]*$', maxLength: 64 });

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

// UPGRADE(Canton 3.7.3): its built-in Ping requires the initiator's authorization.
export const PING_PACKAGE_ID = 'de2cc2f90eb523414ff54e899951dadd8789a4c07e0f71f6d6c9eaf57d412a54';
/** The only Ping template the venue confirms, so a wallet creates no other contract for a challenge. */
export const PING_TEMPLATE_ID = `${PING_PACKAGE_ID}:Canton.Internal.Ping:Ping`;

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
