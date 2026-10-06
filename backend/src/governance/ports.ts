export type OperatorDecision = 'accept' | 'reject' | 'withdraw';

export interface GovernanceDecision {
  readonly proposalId: string;
  readonly action: OperatorDecision;
  readonly previousOperator: string;
  readonly successor: string;
  readonly actor: string;
  readonly decidedAt: string;
}

export interface GovernancePool {
  readonly poolId: string;
  readonly currentOperator: string;
  readonly proposal: Pick<GovernanceDecision, 'proposalId' | 'previousOperator' | 'successor'> | null;
}

export interface GovernancePoolStatus extends GovernancePool {
  readonly delegated: boolean;
  readonly lastDecision: GovernanceDecision | null;
}

/** One fixed ledger identity; a venue handover changes every pool in one transaction. */
export interface GovernanceLedger {
  snapshot(): Promise<GovernancePool[]>;
  status(): Promise<GovernancePoolStatus[]>;
  /** Interpret a proposal without submitting it, so invalid parties cannot begin a handover. */
  validateSuccessor(pool: GovernancePool, successor: string): Promise<void>;
  proposeAll(successor: string): Promise<void>;
  decideAll(action: OperatorDecision): Promise<void>;
  approveAccess(poolId: string, trader: string): Promise<string>;
}
