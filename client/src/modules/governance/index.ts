import type { Send } from '../../core/http.js';
import {
  approveAccess,
  decideOperatorChange,
  getGovernanceStatus,
  proposeOperator,
} from './succession.js';
import type { GovernanceApi } from './types.js';
import { decidePoolProposal, listPoolProposals } from './pool-proposals.js';

export function createGovernanceApi(send: Send): GovernanceApi {
  return {
    listPoolProposals: (options) => listPoolProposals(send, options),
    decidePoolProposal: (proposalId, decision, options) => decidePoolProposal(send, proposalId, decision, options),
    status: (options) => getGovernanceStatus(send, options),
    propose: (successor, options) => proposeOperator(send, successor, options),
    decide: (action, options) => decideOperatorChange(send, action, options),
    approveAccess: (poolId, trader, options) => approveAccess(send, poolId, trader, options),
  };
}

export type { GovernanceApi } from './types.js';
