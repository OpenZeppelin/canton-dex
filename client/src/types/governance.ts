/** A party registered in the venue, with its display name. */
export interface NamedParty {
  partyId: string;
  displayName: string;
}

/** A pending proposal to appoint a successor as one pool's operator. */
export interface OperatorProposal {
  proposalId: string;
  previousOperator: string;
  successor: string;
}

/**
 * A confirmed operator succession decision.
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
 * A pool's operator assignment and succession state.
 *
 * `operatorChangePending` stays true while the backend releases the previous
 * operator's requests. The pool cannot resume until this cleanup completes.
 *
 * `delegated` indicates an active settlement delegation for `currentOperator`.
 * Rejecting or withdrawing a proposal leaves the previous operator assigned
 * without restoring its delegation.
 *
 * `lastDecision` is the most recent confirmed decision and can coexist with a
 * newer `proposal`. `null` means no decision is visible to the caller; it does
 * not encode rejection or withdrawal.
 */
export interface GovernancePool {
  poolId: string;
  name: string;
  currentOperator: string;
  paused: boolean;
  operatorChangePending: boolean;
  proposal: OperatorProposal | null;
  delegated: boolean;
  /** Whether the server has activated this pool's current operator identity. */
  operatorReady: boolean;
  lastDecision: GovernanceDecision | null;
}

/**
 * Pool operators, succession state and eligible parties visible to the caller.
 *
 * `candidates` contains registered operator parties configured on the server,
 * filtered by caller visibility. `traders` contains registered trader parties
 * for access approval and is populated only for operators assigned a pool.
 * The DVV sees all pools; operators see pools they operate or for which they
 * are the nominated successor in a current proposal or the latest decision.
 */
export interface GovernanceStatus {
  /** The default operator identity; individual pool assignments are in `pools`. */
  activeOperator: string;
  /** Whether the server currently permits the caller to use operator administration. */
  operating: boolean;
  candidates: NamedParty[];
  traders: NamedParty[];
  pools: GovernancePool[];
}

/** `accept` and `reject` belong to the successor; `withdraw` to the DVV. */
export type OperatorDecision = 'accept' | 'reject' | 'withdraw';
