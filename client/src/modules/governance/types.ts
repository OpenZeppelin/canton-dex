import type { RequestOptions } from '../../types/common.js';
import type { GovernanceStatus, OperatorDecision } from '../../types/governance.js';

/** The venue-wide operator change, and the access approvals that follow it. */
export interface GovernanceApi {
  status(options?: RequestOptions): Promise<GovernanceStatus>;
  propose(successor: string, options?: RequestOptions): Promise<void>;
  decide(action: OperatorDecision, options?: RequestOptions): Promise<void>;
  approveAccess(poolId: string, trader: string, options?: RequestOptions): Promise<void>;
}
