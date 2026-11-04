/**
 * Whether an operator has paused the pool at the venue.
 *
 * The venue blocks new quotes, preparations, submissions and batch dispatch
 * while paused. Work already authorized may finish. History, positions,
 * recovery and confirmation stay available. The pause is stored in the venue's
 * database and is independent of ledger state and pool health. `pausedAt` is
 * null while active and keeps the first pause time when a pause repeats.
 */
export interface PoolPause {
  paused: boolean;
  pausedAt: string | null;
}

/**
 * A pool in the venue's current catalogue.
 *
 * An operator may approve access to a listed pool. Trading requires the
 * trader's own confirmed access on the ledger.
 */
export interface PoolSummary extends PoolPause {
  poolId: string;
  name: string;
  /**
   * Whether the latest saved snapshot has positive LP supply. Null means no
   * snapshot is available; the field may be omitted. Trading still requires
   * access and a healthy live pool.
   */
  hasLiquidity?: boolean | null;
  /** Ledger-confirmed identities, independent of the pool's editable name. The field may be omitted. */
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

/** A Canton instrument identified by its issuing admin and that admin's instrument id. */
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

/** An instrument pair and a fee in whole basis points. The dvv configures the remaining terms on acceptance. */
export interface PoolProposalTerms {
  dvv: string;
  baseInstrumentId: InstrumentId;
  quoteInstrumentId: InstrumentId;
  feeBps: string;
}

/**
 * Ledger-confirmed pool terms and balances.
 *
 * Amounts remain decimal strings in this client. A `Decimal` supports 28
 * integer and 10 fractional digits, beyond JavaScript number precision. A pool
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
 * An operator's pool proposal. The venue assigns the authority, the factory and
 * the owners, so none of them is a parameter here.
 */
export interface CreatePoolProposal {
  name: string;
  baseInstrumentId: InstrumentId;
  quoteInstrumentId: InstrumentId;
  feeBps: string;
}

/** The pool authority sets the first deposit's quote per base and chooses the LP factories on acceptance. */
export type PoolProposalDecision =
  | { action: 'accept'; initialRatio: string; lpAllocationFactory: string; lpSettlementFactory: string }
  | { action: 'reject' };

/**
 * Pool proposal status.
 *
 * `UNRESOLVED` awaits a ledger outcome. `FAILED` is final: the command was
 * rejected and `error` gives the reason. A `PENDING` proposal can also carry a
 * reconciliation or withdrawal error while retaining its ledger contract.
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
 * A registered instrument available for pool proposals.
 *
 * `admin` and `id` identify it together. Different administrators may reuse
 * the same `symbol` and `id`. `decimals` is the instrument's accepted precision.
 */
export interface RegisteredInstrument {
  admin: string;
  id: string;
  symbol: string;
  decimals: number;
}

/**
 * Venue configuration for a new pool proposal.
 *
 * The venue supplies the parties. The caller chooses a pair from
 * `instruments`; the backend rejects instruments outside that catalogue.
 */
export interface PoolCreationOptions {
  factoryId: string;
  dvv: string;
  venueOperator: string;
  instruments: readonly RegisteredInstrument[];
}

/** An active contract that implements a token-standard factory interface. */
export interface FactoryContract {
  contractId: string;
  templateId: string;
}

/**
 * The DVV's LP factories for accepting a pool proposal.
 *
 * Each list holds active contracts that implement its interface with the DVV
 * as admin. The backend checks the chosen factories again on acceptance.
 */
export interface PoolAcceptanceOptions {
  allocationFactories: readonly FactoryContract[];
  settlementFactories: readonly FactoryContract[];
}
