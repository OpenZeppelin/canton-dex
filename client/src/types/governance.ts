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
 * A proposal as the ledger confirmed its decision.
 *
 * `actor` is the successor for `accept` and `reject`, and the DVV for
 * `withdraw`. `decidedAt` is the ISO time the ledger confirmed it.
 */
export interface GovernanceDecision extends OperatorProposal {
  action: OperatorDecision;
  actor: string;
  decidedAt: string;
}

/**
 * One pool during an operator change.
 *
 * `operatorChangePending` stays true while the venue releases the requests of
 * the previous operator. The pool stays paused at least until then.
 *
 * `delegated` is true while an operator holds the pool's delegation.
 * `currentOperator` alone does not say so: a rejected or withdrawn proposal
 * leaves the previous operator named but without a delegation.
 *
 * `lastDecision` is the most recent decision the ledger confirmed, and it can
 * coexist with a newer `proposal`. `null` means the venue knows of no
 * decision, not that a proposal was rejected or withdrawn.
 */
export interface GovernancePool {
  poolId: string;
  name: string;
  currentOperator: string;
  paused: boolean;
  operatorChangePending: boolean;
  proposal: OperatorProposal | null;
  delegated: boolean;
  lastDecision: GovernanceDecision | null;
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
