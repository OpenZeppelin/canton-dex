import { segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { PoolProposal, PoolProposalDecision } from '../../types/pool.js';

/** Newest first, including prior decisions. DVV only. */
export function listPoolProposals(send: Send, options?: RequestOptions): Promise<PoolProposal[]> {
  return send<PoolProposal[]>({ method: 'GET', path: '/v1/governance/pool-proposals' }, options);
}

/** A decision can return while ledger confirmation or settlement permission is pending. */
export function decidePoolProposal(
  send: Send,
  proposalId: string,
  decision: PoolProposalDecision,
  options?: RequestOptions,
): Promise<PoolProposal> {
  return send<PoolProposal>(
    {
      method: 'POST',
      path: `/v1/governance/pool-proposals/${segment(proposalId)}/decide`,
      body: decision,
    },
    options,
  );
}
