import type { Send } from '../../core/http.js';
import {
  approveAccess,
  decideOperatorChange,
  getGovernanceStatus,
  proposeOperator,
} from './succession.js';
import type { GovernanceApi } from './types.js';
import { decidePoolProposal, listPoolProposals } from './pool-proposals.js';
import { decideAccessRequest, listAccessRequests } from './access-requests.js';

export function createGovernanceApi(send: Send): GovernanceApi {
  return {
    listPoolProposals: (options) => listPoolProposals(send, options),
    decidePoolProposal: (proposalId, decision, options) => decidePoolProposal(send, proposalId, decision, options),
    status: (options) => getGovernanceStatus(send, options),
    propose: (poolId, successor, options) => proposeOperator(send, poolId, successor, options),
    decide: (poolId, action, options) => decideOperatorChange(send, poolId, action, options),
    approveAccess: (poolId, trader, options) => approveAccess(send, poolId, trader, options),
    listAccessRequests: (options) => listAccessRequests(send, options),
    decideAccessRequest: (id, action, options) => decideAccessRequest(send, id, action, options),
  };
}

export type { GovernanceApi } from './types.js';
