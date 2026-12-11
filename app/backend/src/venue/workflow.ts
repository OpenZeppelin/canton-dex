import type { PoolPause } from '@canton-dex/shared';
import type { Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { waitForSettlementPass } from '../settlements/store.js';
import type { OperatorPools, TraderPools } from './pools.js';
import { loadPausedPoolIds, savePoolPause } from './store.js';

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

/**
 * Pauses a pool of the operator's delegation once no settlement pass of the pool runs, and returns its pause, which
 * another operator may have lifted meanwhile.
 */
export async function pausePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  const result = await loadOperatorPools(operator);
  if (result.outcome !== 'delegated' || !result.pools.some((pool) => pool.poolId === poolId)) throw new NotFound();
  await savePoolPause(db, { poolId, paused: true });
  if ((await waitForSettlementPass(db, poolId)) === 'still-running')
    throw new HttpError(503, 'A settlement pass of the paused pool still runs. Pause the pool again to wait for it.');
  return { poolId, paused: (await loadPausedPoolIds(db)).has(poolId) } satisfies PoolPause;
}

/** Resumes a pool, also one that left the operator's delegation since its pause. */
export async function resumePool({ db, loadOperatorPools }: VenueServices, operator: Caller, poolId: string) {
  // Throws `AccessDenied` for an account that is not the venue operator, whatever the delegation covers.
  await loadOperatorPools(operator);
  return savePoolPause(db, { poolId, paused: false });
}
