export type OperatorDecision = 'accept' | 'reject' | 'withdraw';

export interface GovernancePool {
  readonly poolId: string;
  readonly currentOperator: string;
  readonly proposal: {
    readonly proposalId: string;
    readonly previousOperator: string;
    readonly successor: string;
  } | null;
}

/** One fixed ledger identity; a venue handover changes every pool in one transaction. */
export interface GovernanceLedger {
  snapshot(): Promise<GovernancePool[]>;
  proposeAll(successor: string): Promise<void>;
  decideAll(action: OperatorDecision): Promise<void>;
  approveAccess(poolId: string, trader: string): Promise<string>;
}
