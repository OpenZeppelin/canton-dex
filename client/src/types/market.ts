import type { InstrumentId } from './pool.js';

/** A USD price observation and the interval during which its source considers it valid. */
export interface PoolMarketUsdPrice {
  instrument: InstrumentId;
  usd: string;
  source: string;
  observedAt: string;
  expiresAt: string;
}

export type PoolMarketPriceStatus = 'FRESH' | 'STALE' | 'MISSING';

export interface PoolMarketPriceView {
  status: PoolMarketPriceStatus;
  price: PoolMarketUsdPrice | null;
}

/** Aggregate results of one confirmed batch, without trader or individual request details. */
export interface PoolMarketHistoryPoint {
  at: string;
  spotPrice: string | null;
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string | null;
  feeBps: string | null;
  swapCount: number;
  baseVolume: string;
  quoteVolume: string;
  baseFees: string | null;
  quoteFees: string | null;
}

/** One page of confirmed pool batches, newest first. */
export interface PoolMarketHistory {
  poolId: string;
  items: readonly PoolMarketHistoryPoint[];
  nextCursor: string | null;
}

export interface PoolMarketHistoryQuery {
  /** Opaque cursor returned by the previous page. */
  before?: string;
  /** Between 1 and 100; the backend defaults to 50. */
  limit?: number;
}

export interface PoolMarketSparklinePoint {
  at: string;
  spotPrice: string;
}

/** Up to 169 hourly observations from the last seven days, oldest first. */
export interface PoolMarketSparkline {
  poolId: string;
  from: string;
  to: string;
  items: readonly PoolMarketSparklinePoint[];
}

/** Pool metadata and optional cached TVL. TVL is null if the saved pool state or USD prices are no longer current. */
export interface PoolMarketPreview {
  poolId: string;
  baseInstrument: InstrumentId;
  quoteInstrument: InstrumentId;
  feeBps: string;
  tvlUsd: string | null;
  asOf: string | null;
}

export interface PoolMarketWindowTotals {
  swapCount: number;
  knownFeeSwapCount: number;
  baseVolume: string;
  quoteVolume: string;
  baseFees: string | null;
  quoteFees: string | null;
}

/** Token totals valued at the current USD prices reported alongside the summary. */
export interface PoolMarketWindow24h extends PoolMarketWindowTotals {
  from: string;
  to: string;
  valuationBasis: 'CURRENT_PRICES';
  volumeUsd: string | null;
  feesUsd: string | null;
}

/** Coverage of this venue's confirmed settlement journal. */
export interface PoolMarketCoverage {
  source: 'VENUE_CONFIRMED_SETTLEMENTS';
  historySince: string | null;
  lastConfirmedAt: string | null;
  settlementCount: number;
  backfillPending: boolean;
}

export interface PoolMarketSummary {
  poolId: string;
  name: string;
  baseInstrument: InstrumentId;
  quoteInstrument: InstrumentId;
  baseReserve: string;
  quoteReserve: string;
  lpTokenSupply: string;
  feeBps: string;
  /** Quote units per base unit; null for an empty pool. */
  spotPrice: string | null;
  stateId: string;
  asOf: string;
  pricing: { base: PoolMarketPriceView; quote: PoolMarketPriceView };
  tvlUsd: string | null;
  window24h: PoolMarketWindow24h;
  /** Percent: 24-hour fees / current TVL × 365 × 100, without compounding. */
  aprEstimated: string | null;
  coverage: PoolMarketCoverage;
}
