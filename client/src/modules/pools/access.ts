import { segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { PoolAccessRequest, PoolAccessStatus } from '../../types/pool.js';

export function getPoolAccess(send: Send, options?: RequestOptions): Promise<PoolAccessStatus[]> {
  return send<PoolAccessStatus[]>({ method: 'GET', path: '/v1/pool-access' }, options);
}

export function requestPoolAccess(
  send: Send,
  poolId: string,
  options?: RequestOptions,
): Promise<PoolAccessRequest> {
  return send<PoolAccessRequest>(
    { method: 'POST', path: `/v1/pools/${segment(poolId)}/access-requests`, body: {} },
    options,
  );
}
