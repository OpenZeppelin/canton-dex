import type {
  CreateProposal,
  LedgerPool,
  PendingProposal,
  PendingDecision,
  PoolDecision,
  PoolDetail,
  Proposal,
  ProposalStatus,
  ProposalTerms,
} from './model.js';
import { Conflict } from '../platform/errors.js';

/** Definite proof that the participant rejected a pool command. */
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

/** Decisions run with the venue DVV's service identity, never an operator or browser JWT. */
export interface PoolAuthorityLedger {
  decide(pending: PendingDecision): Promise<void>;
  recover(pending: PendingDecision): Promise<PoolConfirmation | undefined>;
}

/** A decision claim fences operator withdrawal and survives backend restarts. */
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

/** A proposal's confirmed ledger state: proposed (PENDING) or decided, with the created pool. */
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
  /** The DVV's current pools, named from `names` where the venue stored a name. */
  pools(names: ReadonlyMap<string, string>, dvv: string): Promise<LedgerPool[]>;
}

/** The durable proposals and pool catalog that the workflow reads and advances. */
export interface PoolProgress {
  dvv(): Promise<string>;
  get(id: string, operatorParty?: string): Promise<Proposal>;
  proposals(operatorParty?: string): Promise<Proposal[]>;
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

/** The venue's offchain gate for new trading requests. Recovery does not use this gate. */
export interface PoolTrading {
  requireTrading(poolId: string): Promise<void>;
}
