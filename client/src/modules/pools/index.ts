import type { Send } from '../../core/http.js';
import { getPoolAccess, requestPoolAccess } from './access.js';
import { getPool } from './get.js';
import { listPools } from './list.js';
import { getPoolMarket, poolMarketHistory, poolMarketPreview, poolMarketSparkline } from './market.js';
import type { PoolsApi } from './types.js';

export function createPoolsApi(send: Send): PoolsApi {
  return {
    list: (options) => listPools(send, options),
    get: (poolId, options) => getPool(send, poolId, options),
    market: (poolId, options) => getPoolMarket(send, poolId, options),
    marketHistory: (poolId, query, options) => poolMarketHistory(send, poolId, query, options),
    marketSparkline: (poolId, options) => poolMarketSparkline(send, poolId, options),
    marketPreview: (poolId, options) => poolMarketPreview(send, poolId, options),
    access: (options) => getPoolAccess(send, options),
    requestAccess: (poolId, options) => requestPoolAccess(send, poolId, options),
  };
}

export type { PoolsApi } from './types.js';
