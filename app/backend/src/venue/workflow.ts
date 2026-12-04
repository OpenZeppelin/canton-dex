import type { Caller } from '../iam/authentication.js';
import type { OperatorPools } from './pools.js';

/** Lists pools the operator may approve. Traders and operators without a delegation get an empty list. */
export async function listPools(caller: Caller, loadOperatorPools: OperatorPools) {
  if (caller.account.role !== 'OPERATOR') return [];
  const result = await loadOperatorPools(caller);
  return result.outcome === 'delegated' ? result.pools : [];
}
