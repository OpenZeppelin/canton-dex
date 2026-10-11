import { segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type {
  PoolMarketHistory,
  PoolMarketHistoryQuery,
  PoolMarketPreview,
  PoolMarketSparkline,
  PoolMarketSummary,
} from '../../types/market.js';

export async function getPoolMarket(send: Send, poolId: string, options?: RequestOptions): Promise<PoolMarketSummary> {
  return send<PoolMarketSummary>({ method: 'GET', path: `/v1/pools/${segment(poolId)}/market` }, options);
}

export async function poolMarketHistory(
  send: Send,
  poolId: string,
  query: PoolMarketHistoryQuery = {},
  options?: RequestOptions,
): Promise<PoolMarketHistory> {
  return send<PoolMarketHistory>(
    {
      method: 'GET',
      path: `/v1/pools/${segment(poolId)}/market/history`,
      query: { before: query.before, limit: query.limit },
    },
    options,
  );
}

export async function poolMarketSparkline(
  send: Send,
  poolId: string,
  options?: RequestOptions,
): Promise<PoolMarketSparkline> {
  return send<PoolMarketSparkline>({ method: 'GET', path: `/v1/pools/${segment(poolId)}/market/sparkline` }, options);
}

export async function poolMarketPreview(
  send: Send,
  poolId: string,
  options?: RequestOptions,
): Promise<PoolMarketPreview> {
  return send<PoolMarketPreview>({ method: 'GET', path: `/v1/pools/${segment(poolId)}/market/preview` }, options);
}
