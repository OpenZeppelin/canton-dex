import { Type, type Static } from '@sinclair/typebox';
import { TokenAmount, decimalToUnits, isPositiveDecimal, isQuantized } from './amounts.js';
import { createNonBlank, walletSignature, type DisclosedContract } from './helpers.js';

/** An instrument the test faucet hands out, with the amount a claim suggests and the most one claim may carry. */
export interface FaucetInstrument {
  instrumentId: string;
  decimals: number;
  defaultAmount: string;
  maxAmount: string;
}

/** Whether the faucet grants this amount: decimal text that is positive, at most the instrument's maximum and within its precision. */
export function isGrantable({ decimals, maxAmount }: FaucetInstrument, amount: string): boolean {
  return (
    isPositiveDecimal(amount) && isQuantized(amount, decimals) && decimalToUnits(amount) <= decimalToUnits(maxAmount)
  );
}

/** The body of `POST /v1/faucet/claims`: grantable amounts of distinct instruments. */
export const FaucetRequest = Type.Object(
  { amounts: Type.Array(TokenAmount, { minItems: 1, maxItems: 20 }) },
  { additionalProperties: false },
);

export type FaucetRequest = Static<typeof FaucetRequest>;

/** The scheme the participant hashes a prepared transaction with. A wallet recomputes the hash with it before signing. */
export const PREPARED_TRANSACTION_HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V3';

/** The Daml module that defines the faucet grant. */
export const FAUCET_GRANT_MODULE = 'TestTokenFaucet';
/** The Daml template of a faucet grant. */
export const FAUCET_GRANT_TEMPLATE = 'TestTokenGrant';
/** The choice a trader exercises on a faucet grant to claim it. */
export const FAUCET_CLAIM_CHOICE = 'TestTokenGrant_Claim';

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
  registry: DisclosedContract;
}

/** The body of `POST /v1/faucet/claims/submit`. */
export const FaucetSubmission = Type.Object(
  { grantId: Type.String({ format: 'uuid' }), signature: walletSignature },
  { additionalProperties: false },
);

export type FaucetSubmission = Static<typeof FaucetSubmission>;

/** A completed claim, as its on-ledger receipt records it. */
const grantId = createNonBlank(100);
export const FaucetClaim = Type.Object({ grantId, amounts: Type.Array(TokenAmount) });
export type FaucetClaim = Static<typeof FaucetClaim>;

export const FaucetClaimLookup = Type.Object(
  { grantIds: Type.Array(grantId, { minItems: 1, maxItems: 20 }) },
  { additionalProperties: false },
);
export type FaucetClaimLookup = Static<typeof FaucetClaimLookup>;

/** The path of `GET /v1/faucet/claims/:id`: the claim's grant ID. */
export const FaucetClaimPath = Type.Object({ id: grantId }, { additionalProperties: false });
export type FaucetClaimPath = Static<typeof FaucetClaimPath>;

/** What a party holds of one instrument. Locked holdings are committed to a pending settlement. */
export interface Balance {
  admin: string;
  instrumentId: string;
  available: string;
  locked: string;
}
