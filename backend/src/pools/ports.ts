import type {
  CreateProposal,
  LedgerPool,
  PendingProposal,
  PendingDecision,
  PoolAcceptanceOptions,
  PoolDecision,
  PoolDetail,
  Proposal,
  ProposalStatus,
  ProposalTerms,
} from './model.js';
import { Conflict } from '../platform/errors.js';

/** A confirmed participant rejection of a pool command. */
export class PoolRejected extends Error {
  constructor(cause: unknown) {
    super('Canton rejected the command', { cause });
  }
}

/** An inactive factory at the DVV snapshot prevents a still-pending proposal from creating a pool. */
export class PoolDecisionObsolete extends Conflict {
  constructor() {
    super('The pool proposal belongs to a retired factory.');
  }
}

/** Submits and confirms decisions with the venue DVV's service identity. */
export interface PoolAuthorityLedger {
  options(): Promise<PoolAcceptanceOptions>;
  decide(pending: PendingDecision): Promise<void>;
  recover(pending: PendingDecision): Promise<PoolConfirmation | undefined>;
}

/** Persists decision claims that prevent operator withdrawal and survive backend restarts. */
export interface PoolAuthorityProgress {
  dvv(): Promise<string>;
  party(accountId: string): Promise<string | null>;
  proposals(): Promise<Proposal[]>;
  get(id: string): Promise<Proposal>;
  decisions(): Promise<PendingDecision[]>;
  claimDecision(id: string, decision: PoolDecision): Promise<PendingDecision | undefined>;
  completeDecision(id: string): Promise<void>;
  failedDecision(id: string): Promise<void>;
  decisionError(id: string): Promise<void>;
  finish(id: string, status: ProposalStatus, updateId: string, pool: LedgerPool | null): Promise<void>;
}

/** A confirmed proposal (PENDING) or final outcome; only CREATED carries the new pool. */
export interface PoolConfirmation {
  readonly proposalCid: string;
  readonly status: ProposalStatus;
  readonly updateId: string;
  readonly pool: LedgerPool | null;
}

/** The operator's pool factory, proposals and pool contracts. */
export interface PoolLedger {
  readonly packageId: string;
  operator(): Promise<string>;
  offset(): Promise<bigint>;
  factory(dvv: string): Promise<string>;
  propose(proposal: Proposal, commandId: string): Promise<PoolConfirmation>;
  withdraw(proposal: Proposal, commandId: string): Promise<PoolConfirmation>;
  /** The proposal's confirmed states since its begin offset, in ledger order. */
  recover(pending: PendingProposal): Promise<PoolConfirmation[]>;
  /** Current pools for this operator and DVV, using stored names from `names` when available. */
  pools(names: ReadonlyMap<string, string>, dvv: string): Promise<LedgerPool[]>;
}

/** Stores proposal progress and the pool catalog for the operator workflow. */
export interface PoolProgress {
  dvv(): Promise<string>;
  get(id: string, operatorParty?: string): Promise<Proposal>;
  proposals(operatorParty?: string): Promise<Proposal[]>;
  hasPending(): Promise<boolean>;
  pending(operatorParty?: string): Promise<readonly PendingProposal[]>;
  reserve(
    id: string,
    input: CreateProposal,
    settings: ProposalTerms,
    factoryId: string,
    accountId: string,
    offset: bigint,
  ): Promise<Proposal>;
  proposed(id: string, proposalCid: string, updateId: string): Promise<void>;
  unresolved(id: string): Promise<void>;
  failedSubmission(id: string, withdrawal: boolean): Promise<void>;
  reconciliationError(id: string, failed: boolean): Promise<void>;
  finish(id: string, status: ProposalStatus, updateId: string, pool: LedgerPool | null): Promise<void>;
  claimWithdrawal(id: string, commandId: string): Promise<boolean>;
  save(pool: LedgerPool): Promise<void>;
  names(): Promise<ReadonlyMap<string, string>>;
  pools(packageId: string): Promise<readonly PoolDetail[]>;
  pool(id: string, packageId: string): Promise<PoolDetail>;
  setPaused(id: string, paused: boolean, packageId: string): Promise<PoolDetail>;
}

/** Checks the offchain pause before admitting new trading requests; recovery bypasses this check. */
export interface PoolTrading {
  requireTrading(poolId: string): Promise<void>;
}
