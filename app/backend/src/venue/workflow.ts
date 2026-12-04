import type { Caller } from '../iam/authentication.js';
import type { OperatorPools, TraderPools } from './pools.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  listTraderPools: TraderPools;
}

/** Lists the trader's venue catalogue or the operator's delegated pools. */
export async function listPools(caller: Caller, { loadOperatorPools, listTraderPools }: PoolQueries) {
  if (caller.account.role === 'TRADER') return listTraderPools(caller);
  const result = await loadOperatorPools(caller);
  return result.outcome === 'delegated' ? result.pools : [];
}
