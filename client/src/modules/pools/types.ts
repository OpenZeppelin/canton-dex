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
  list(options?: RequestOptions): Promise<PoolSummary[]>;
  get(poolId: string, options?: RequestOptions): Promise<PoolDetail>;
  market(poolId: string, options?: RequestOptions): Promise<PoolMarketSummary>;
  marketHistory(poolId: string, query?: PoolMarketHistoryQuery, options?: RequestOptions): Promise<PoolMarketHistory>;
  marketSparkline(poolId: string, options?: RequestOptions): Promise<PoolMarketSparkline>;
  marketPreview(poolId: string, options?: RequestOptions): Promise<PoolMarketPreview>;
  access(options?: RequestOptions): Promise<PoolAccessStatus[]>;
  requestAccess(poolId: string, options?: RequestOptions): Promise<PoolAccessRequest>;
}
