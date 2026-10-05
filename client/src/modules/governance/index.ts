import type { Send } from '../../core/http.js';
import {
  approveAccess,
  decideOperatorChange,
  getGovernanceStatus,
  proposeOperator,
} from './succession.js';
import type { GovernanceApi } from './types.js';

export function createGovernanceApi(send: Send): GovernanceApi {
  return {
    status: (options) => getGovernanceStatus(send, options),
    propose: (successor, options) => proposeOperator(send, successor, options),
    decide: (action, options) => decideOperatorChange(send, action, options),
    approveAccess: (poolId, trader, options) => approveAccess(send, poolId, trader, options),
  };
}

export type { GovernanceApi } from './types.js';
