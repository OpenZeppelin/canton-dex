import type { Caller } from '../iam/authentication.js';
import type { OperatorPools, TraderPools } from './pools.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  loadTraderPools: TraderPools;
}

/** Lists the trader's venue catalogue or the operator's delegated pools. */
export async function listPools(caller: Caller, { loadOperatorPools, loadTraderPools }: PoolQueries) {
  if (caller.account.role === 'TRADER') return loadTraderPools(caller);
  const result = await loadOperatorPools(caller);
  return result.outcome === 'delegated' ? result.pools : [];
}
