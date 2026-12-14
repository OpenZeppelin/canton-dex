import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { NotFound } from '../platform/errors.js';
import type { OperatorPools, TraderPools } from './pools.js';
import { savePoolPause } from './store.js';

export interface PoolQueries {
  loadOperatorPools: OperatorPools;
  listTraderPools: TraderPools;
}

export type VenueServices = PoolQueries & { readonly db: Db };

/** Lists the trader's venue catalogue or the operator's delegated pools. */
export async function listPools({ loadOperatorPools, listTraderPools }: PoolQueries, caller: Caller) {
  if (caller.account.role === 'TRADER') return listTraderPools(caller);
  const result = await loadOperatorPools(caller);
  return result.outcome === 'delegated' ? result.pools : [];
}

/** Pauses a pool of the operator's delegation. A settlement pass that already runs finishes. */
export async function pausePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  const result = await loadOperatorPools(operator);
  if (result.outcome !== 'delegated' || !result.pools.some((pool) => pool.poolId === poolId)) throw new NotFound();
  return savePoolPause(db, { poolId, paused: true });
}

/** Resumes a pool, also one that left the operator's delegation since its pause. */
export async function resumePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  // Throws `AccessDenied` for an account that is not the venue operator, whatever the delegation covers.
  await loadOperatorPools(operator);
  return savePoolPause(db, { poolId, paused: false });
}
