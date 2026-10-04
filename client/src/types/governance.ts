/** A party the venue knows, with the name it shows for it. */
export interface NamedParty {
  partyId: string;
  displayName: string;
}

/** The offer of one pool's operation to a successor, awaiting its decision. */
export interface OperatorProposal {
  proposalId: string;
  previousOperator: string;
  successor: string;
}

/**
 * One pool during an operator change.
 *
 * `operatorChangePending` stays true while the venue releases the requests of
 * the previous operator. The pool stays paused at least until then.
 */
export interface GovernancePool {
  poolId: string;
  name: string;
  currentOperator: string;
  paused: boolean;
  operatorChangePending: boolean;
  proposal: OperatorProposal | null;
}

/**
 * Who operates the venue, who could, and where each pool stands.
 *
 * An operator change covers every pool at once. `candidates` are the operator
 * parties the venue knows; `traders` are the parties an active operator can
 * approve for a pool.
 */
export interface GovernanceStatus {
  activeOperator: string;
  candidates: NamedParty[];
  traders: NamedParty[];
  pools: GovernancePool[];
}

/** `accept` and `reject` belong to the successor; `withdraw` to the DVV. */
export type OperatorDecision = 'accept' | 'reject' | 'withdraw';
