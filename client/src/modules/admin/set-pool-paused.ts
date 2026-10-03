import { segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { PoolDetail } from '../../types/pool.js';

/**
 * Pauses a pool at the venue, or resumes it. Operators only.
 *
 * Repeating a pause keeps the first `pausedAt`. A resume keeps every queue's
 * automatic settlement policy, so dispatch restarts as it was configured. A
 * batch the venue authorized before the pause can still finish.
 */
export async function setPoolPaused(
  send: Send,
  poolId: string,
  paused: boolean,
  options?: RequestOptions,
): Promise<PoolDetail> {
  return send<PoolDetail>(
    { method: 'PUT', path: `/v1/admin/pools/${segment(poolId)}/pause`, body: { paused } },
    options,
  );
}
