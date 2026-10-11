import type { TransactionPreparation } from './common.js';
import type { InstrumentId, RegisteredInstrument } from './pool.js';

/**
 * The caller's default-account balance for one instrument at one ledger offset.
 *
 * `locked` sums all locked holdings, including allocations for swaps and
 * liquidity operations. `decimals` is the instrument's accepted precision;
 * the venue rejects requested amounts with more fractional digits.
 */
export interface TokenBalance {
  instrument: InstrumentId;
  symbol: string;
  decimals: number;
  available: string;
  locked: string;
  total: string;
}

/** All balances from one read and the ledger offset used for that read. */
export interface TokenBalances {
  balances: readonly TokenBalance[];
  asOfOffset: number;
}

/** An instrument amount with its symbol and precision. */
export interface TokenAmount {
  instrument: InstrumentId;
  symbol: string;
  decimals: number;
  amount: string;
}

/**
 * Development faucet claim status.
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
 * The wallet receives the transaction hash and signs it according to the key's
 * algorithm. The backend retains the prepared transaction bytes.
 */
export interface FaucetPreparation extends TransactionPreparation {
  amounts: readonly TokenAmount[];
}
