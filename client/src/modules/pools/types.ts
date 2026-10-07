import type { RequestOptions } from '../../types/common.js';
import type { PoolAccessRequest, PoolAccessStatus, PoolDetail, PoolSummary } from '../../types/pool.js';

/** The venue's pool catalogue. */
export interface PoolsApi {
  list(options?: RequestOptions): Promise<PoolSummary[]>;
  get(poolId: string, options?: RequestOptions): Promise<PoolDetail>;
  access(options?: RequestOptions): Promise<PoolAccessStatus[]>;
  requestAccess(poolId: string, options?: RequestOptions): Promise<PoolAccessRequest>;
}
