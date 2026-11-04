import type { RequestOptions } from '../../types/common.js';
import type { GovernanceStatus, OperatorDecision } from '../../types/governance.js';
import type { PoolAcceptanceOptions, PoolAccessRequest, PoolProposal, PoolProposalDecision } from '../../types/pool.js';
import { get, post, segment, type Send } from '../../core/http.js';

/** Pool proposal decisions, operator succession and access approvals. */
export interface GovernanceApi {
  /** Newest first, including prior decisions. DVV only. */
  listPoolProposals(options?: RequestOptions): Promise<PoolProposal[]>;
  /** The LP factories an acceptance can choose. DVV only. */
  poolProposalOptions(options?: RequestOptions): Promise<PoolAcceptanceOptions>;
  /** DVV decision. The response can precede ledger confirmation or settlement permission. */
  decidePoolProposal(
    proposalId: string,
    decision: PoolProposalDecision,
    options?: RequestOptions,
  ): Promise<PoolProposal>;
  /** Candidates, pool operators and succession state visible to the caller. */
  status(options?: RequestOptions): Promise<GovernanceStatus>;
  /**
   * Proposes `successor` as the selected pool's operator. DVV only.
   *
   * The backend pauses the pool first. Creating the proposal revokes the
   * previous operator's settlement delegation.
   */
  propose(poolId: string, successor: string, options?: RequestOptions): Promise<void>;
  /**
   * The nominated successor accepts or rejects; the DVV withdraws.
   * Acceptance leaves the pool paused. It may already be confirmed on the
   * ledger when server activation reports an error; read status before retrying.
   */
  decide(poolId: string, action: OperatorDecision, options?: RequestOptions): Promise<void>;
  /**
   * Grants access to a trader with a confirmed party, as the pool's current
   * operator. The new operator must issue its own access and KYC approval.
   */
  approveAccess(poolId: string, trader: string, options?: RequestOptions): Promise<void>;
  /** Access requests for pools currently operated by the caller. Operators only. */
  listAccessRequests(options?: RequestOptions): Promise<PoolAccessRequest[]>;
  /** Approves or rejects an access request. An approval can await ledger confirmation. */
  decideAccessRequest(id: string, action: 'approve' | 'reject', options?: RequestOptions): Promise<PoolAccessRequest>;
}

export function createGovernanceApi(send: Send): GovernanceApi {
  return {
    listPoolProposals: (options) => get(send, '/v1/governance/pool-proposals', options),
    poolProposalOptions: (options) => get(send, '/v1/governance/pool-proposals/options', options),
    decidePoolProposal: (proposalId, decision, options) =>
      post(send, `/v1/governance/pool-proposals/${segment(proposalId)}/decide`, decision, options),
    status: async (options) => get(send, '/v1/governance', options),
    propose: async (poolId, successor, options) => {
      await send({ method: 'POST', path: '/v1/governance/propose', body: { poolId, successor }, empty: true }, options);
    },
    decide: async (poolId, action, options) => {
      await send({ method: 'POST', path: '/v1/governance/decide', body: { poolId, action }, empty: true }, options);
    },
    approveAccess: async (poolId, trader, options) => {
      await send({ method: 'POST', path: '/v1/governance/access', body: { poolId, trader }, empty: true }, options);
    },
    listAccessRequests: (options) => get(send, '/v1/admin/pool-access-requests', options),
    decideAccessRequest: (id, action, options) =>
      post(send, `/v1/admin/pool-access-requests/${segment(id)}/decision`, { action }, options),
  };
}
