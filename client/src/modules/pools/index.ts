import { get, post, segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type {
  PoolMarketHistory,
  PoolMarketHistoryQuery,
  PoolMarketPreview,
  PoolMarketSparkline,
  PoolMarketSummary,
} from '../../types/market.js';
import type { PoolAccessRequest, PoolAccessStatus, PoolDetail, PoolSummary } from '../../types/pool.js';

/** Pool catalogue, access requests and aggregate market data. */
export interface PoolsApi {
  /** Active pools, restricted to assigned pools for operators. Listing does not grant trader access. */
  list(options?: RequestOptions): Promise<PoolSummary[]>;
  /** One pool, available to any authenticated caller. */
  get(poolId: string, options?: RequestOptions): Promise<PoolDetail>;
  market(poolId: string, options?: RequestOptions): Promise<PoolMarketSummary>;
  marketHistory(poolId: string, query?: PoolMarketHistoryQuery, options?: RequestOptions): Promise<PoolMarketHistory>;
  marketSparkline(poolId: string, options?: RequestOptions): Promise<PoolMarketSparkline>;
  marketPreview(poolId: string, options?: RequestOptions): Promise<PoolMarketPreview>;
  access(options?: RequestOptions): Promise<PoolAccessStatus[]>;
  requestAccess(poolId: string, options?: RequestOptions): Promise<PoolAccessRequest>;
}

export function createPoolsApi(send: Send): PoolsApi {
  return {
    list: async (options) => get(send, '/v1/pools', options),
    get: async (poolId, options) => get(send, `/v1/pools/${segment(poolId)}`, options),
    market: async (poolId, options) => get(send, `/v1/pools/${segment(poolId)}/market`, options),
    marketHistory: async (poolId, query = {}, options) =>
      get(send, `/v1/pools/${segment(poolId)}/market/history`, options, { before: query.before, limit: query.limit }),
    marketSparkline: async (poolId, options) => get(send, `/v1/pools/${segment(poolId)}/market/sparkline`, options),
    marketPreview: async (poolId, options) => get(send, `/v1/pools/${segment(poolId)}/market/preview`, options),
    access: (options) => get(send, '/v1/pool-access', options),
    requestAccess: (poolId, options) => post(send, `/v1/pools/${segment(poolId)}/access-requests`, {}, options),
  };
}
