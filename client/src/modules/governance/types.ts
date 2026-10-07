import type { RequestOptions } from '../../types/common.js';
import type { GovernanceStatus, OperatorDecision } from '../../types/governance.js';
import type { PoolAccessRequest, PoolProposal, PoolProposalDecision } from '../../types/pool.js';

/** Pool proposal decisions, operator succession and access approvals. */
export interface GovernanceApi {
  listPoolProposals(options?: RequestOptions): Promise<PoolProposal[]>;
  decidePoolProposal(proposalId: string, decision: PoolProposalDecision, options?: RequestOptions): Promise<PoolProposal>;
  status(options?: RequestOptions): Promise<GovernanceStatus>;
  propose(poolId: string, successor: string, options?: RequestOptions): Promise<void>;
  decide(poolId: string, action: OperatorDecision, options?: RequestOptions): Promise<void>;
  approveAccess(poolId: string, trader: string, options?: RequestOptions): Promise<void>;
  listAccessRequests(options?: RequestOptions): Promise<PoolAccessRequest[]>;
  decideAccessRequest(id: string, action: 'approve' | 'reject', options?: RequestOptions): Promise<PoolAccessRequest>;
}
