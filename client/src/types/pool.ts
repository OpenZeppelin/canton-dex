/**
 * Whether an operator has paused the pool at the venue.
 *
 * A paused pool takes no new quotes, preparations or submissions, and the
 * venue starts no batch for it. History, positions, recovery and confirmation
 * stay available. The pause belongs to the venue's database, not to the
 * ledger, and it is separate from the pool's health. `pausedAt` is null while
 * the pool is active, and keeps the first pause time when a pause repeats.
 */
export interface PoolPause {
  paused: boolean;
  pausedAt: string | null;
}

/**
 * A pool in the venue's current catalogue.
 *
 * Presence here means the pool exists and an operator may approve access to
 * it. It says nothing about whether a given trader may trade it: that follows
 * from their own confirmed access on the ledger.
 */
export interface PoolSummary extends PoolPause {
  poolId: string;
  name: string;
  /**
   * Whether the latest saved snapshot has positive LP supply. Null means no
   * snapshot is available; older servers may omit this field. This is a
   * catalogue hint: trading still requires access and a healthy live pool.
   */
  hasLiquidity?: boolean | null;
  /** Ledger-confirmed identities, independent of the pool's editable name. Older servers may omit this field. */
  instrumentPair?: {
    baseInstrumentId: InstrumentId & Partial<Pick<RegisteredInstrument, 'symbol'>>;
    quoteInstrumentId: InstrumentId & Partial<Pick<RegisteredInstrument, 'symbol'>>;
  } | null;
}

export type PoolAccessRequestStatus = 'PENDING' | 'APPROVING' | 'APPROVED' | 'REJECTED' | 'FAILED';

export interface PoolAccessRequest {
  /** Why an approval could not complete; another request needs a new operator decision. */
  error?: string;
  id: string;
  poolId: string;
  trader: string;
  displayName: string;
  status: PoolAccessRequestStatus;
  createdAt: string;
  updatedAt: string;
}

/** Current ledger access and the caller's latest request for each pool. */
export interface PoolAccessStatus {
  poolId: string;
  hasAccess: boolean;
  request: PoolAccessRequest | null;
}

/** A Canton instrument: the admin that issues it, and that admin's own id for it. */
export interface InstrumentId {
  admin: string;
  id: string;
}

/** A pool reserve account owned by the dvv, without a provider. */
export interface PoolAccount {
  owner: string;
  provider: string | null;
  id: string;
}

/** A pair and a whole-bps fee. The dvv configures the rest on acceptance. */
export interface PoolProposalTerms {
  dvv: string;
  baseInstrumentId: InstrumentId;
  quoteInstrumentId: InstrumentId;
  feeBps: string;
}

/**
 * What a pool is made of, as the ledger confirmed it.
 *
 * Every amount is a decimal string, as the ledger stores it. None of them is
 * parsed into a JavaScript number anywhere in this client: a `Decimal` carries
 * 28 integer and 10 fractional digits, which a double cannot hold. A pool
 * starts empty; `initialRatio` is the quote per base its first deposit uses.
 */
export interface PoolTerms extends PoolProposalTerms {
  baseAccount: PoolAccount;
  quoteAccount: PoolAccount;
  lpTokenInstrumentId: InstrumentId;
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string;
  initialRatio: string;
}

/**
 * What an operator proposes. The venue assigns the authority, the factory and
 * the owners, so none of them is a parameter here.
 */
export interface CreatePoolProposal {
  name: string;
  baseInstrumentId: InstrumentId;
  quoteInstrumentId: InstrumentId;
  feeBps: string;
}

/** The pool authority sets the first deposit's quote per base on acceptance. */
export type PoolProposalDecision = { action: 'accept'; initialRatio: string } | { action: 'reject' };

/**
 * Where a proposal stands.
 *
 * `UNRESOLVED` is not a failure: the venue has not seen the outcome yet.
 * `FAILED` is, and it is final: the command was rejected, and `error` says
 * why. A `PENDING` proposal can carry an error too, from a reconciliation or a
 * refused withdrawal, without losing anything it already holds.
 */
export type PoolProposalStatus =
  'SUBMITTING' | 'PENDING' | 'CREATED' | 'REJECTED' | 'WITHDRAWN' | 'UNRESOLVED' | 'FAILED';

export interface PoolProposal {
  proposalId: string;
  name: string;
  settings: PoolProposalTerms;
  status: PoolProposalStatus;
  createdAt: string;
  updatedAt: string;
  proposedBy: string;
  proposalCid: string | null;
  factoryId: string;
  poolId: string | null;
  updateId: string | null;
  error: string | null;
  /** A saved DVV decision is still awaiting confirmation or settlement permission. */
  decisionPending: boolean;
}

/** A pool as it exists on the ledger, with the contracts that hold it. */
export interface PoolDetail extends PoolPause {
  poolId: string;
  name: string;
  settings: PoolTerms;
  configId: string;
  stateId: string;
  packageId: string;
  createdAt: string | null;
  updatedAt: string;
}

/**
 * An instrument the venue registers, as a proposal may choose it.
 *
 * `admin` and `id` name it together: two administrators may register the same
 * `symbol`, and the same `id` under it. `decimals` is the precision the
 * instrument accepts.
 */
export interface RegisteredInstrument {
  admin: string;
  id: string;
  symbol: string;
  decimals: number;
}

/**
 * What a proposal is built against.
 *
 * The caller chooses none of the parties, and takes its pair out of
 * `instruments`. An instrument outside that catalogue is refused.
 */
export interface PoolCreationOptions {
  factoryId: string;
  dvv: string;
  venueOperator: string;
  instruments: readonly RegisteredInstrument[];
}
