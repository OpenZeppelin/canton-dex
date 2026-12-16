import type { PartyRegistrationBlock } from './party.js';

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
  | 'CLAIM_EXPIRED'
  | 'DEPOSIT_QUOTE_CHANGED'
  | 'DEPOSIT_REJECTED'
  | 'WITHDRAWAL_QUOTE_CHANGED'
  | 'WITHDRAWAL_REJECTED'
  | 'REQUEST_ID_IN_USE'
  | 'POOL_PAUSED'
  | 'SWAP_REVIEW_CHANGED'
  | 'SWAP_REJECTED';

/** The `application/problem+json` body of an error response. Clients may receive codes from a newer server. */
export interface ProblemDetails<Code extends string = ProblemCode> {
  status: number;
  title?: string;
  detail?: string;
  /** Separates failures that share an HTTP status, such as `PARTY_ALREADY_EXISTS`. */
  code?: Code;
}
