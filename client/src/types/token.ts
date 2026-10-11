import type { InstrumentId, RegisteredInstrument } from './pool.js';

/**
 * What the caller holds of one instrument, at one ledger observation.
 *
 * `locked` is not gone: it is reserved by an allocation a swap request made,
 * and it comes back if that request is reclaimed. `decimals` is the precision
 * the instrument accepts, and an amount with more fractional digits than that
 * is refused by the venue.
 */
export interface TokenBalance {
  instrument: InstrumentId;
  symbol: string;
  decimals: number;
  available: string;
  locked: string;
  total: string;
}

/** Every balance from one read, with the ledger offset they were taken at. */
export interface TokenBalances {
  balances: readonly TokenBalance[];
  asOfOffset: number;
}

/** One amount of one instrument, carrying the instrument's own precision. */
export interface TokenAmount {
  instrument: InstrumentId;
  symbol: string;
  decimals: number;
  amount: string;
}

/**
 * Where a development claim stands.
 *
 * `AVAILABLE` means the caller can prepare a claim. A completed claim does
 * not prevent another one. `UNRESOLVED` means the venue has not seen this
 * claim's outcome yet.
 */
export type FaucetStatus = 'AVAILABLE' | 'PREPARED' | 'SUBMITTING' | 'UNRESOLVED' | 'COMPLETED';

export interface FaucetResult {
  status: FaucetStatus;
  claimId: string | null;
  preparationId: string | null;
  amounts: readonly TokenAmount[];
  tokens: readonly RegisteredInstrument[];
  updateId: string | null;
  errorCode: string | null;
  error: string | null;
}

/** The development instruments and amounts the caller wants to claim. */
export interface PrepareFaucetClaimInput {
  amounts: readonly {
    instrument: InstrumentId;
    amount: string;
  }[];
}

/** Read one preparation's claim, or omit it to read the caller's latest claim. */
export interface FaucetStatusQuery {
  preparationId?: string;
}

/**
 * The claim the wallet is asked to sign, and the exact amounts it grants.
 *
 * As with a swap, only the hash crosses this boundary. The wallet signs those
 * bytes unchanged and never rebuilds the transaction behind them.
 */
export interface FaucetPreparation {
  preparationId: string;
  preparedTransactionHash: string;
  /** `base64`, as every venue preparation encodes its hash today. */
  hashEncoding: string;
  hashingSchemeVersion: number;
  partyId: string;
  publicKeyFingerprint: string;
  expiresAt: string;
  amounts: readonly TokenAmount[];
}
