/** Aggregate pool data from this venue's confirmed settlement journal. */
import type { PoolDetail } from '../pools/model.js';
import type { Instrument } from '../tokens/model.js';

/** An explicit USD observation, valid only during the source's stated interval. */
export interface UsdPrice {
  readonly instrument: Instrument;
  readonly usd: string;
  readonly source: string;
  readonly observedAt: string;
  readonly expiresAt: string;
}

export interface PriceSource {
  /** The currently authorized observation source for this instrument, if configured. */
  sourceId(instrument: Instrument): string | null;
  price(instrument: Instrument, at: string): Promise<UsdPrice | null>;
  /** Reapply the active source and expiry policy to a persisted observation. */
  restore(price: UsdPrice): UsdPrice | null;
}

export interface PriceView {
  readonly status: 'FRESH' | 'STALE' | 'MISSING';
  readonly price: UsdPrice | null;
}

/** One confirmed batch, with no account, trader or individual request details. */
export interface MarketPoint {
  readonly at: string;
  readonly spotPrice: string | null;
  readonly baseReserve: string;
  readonly quoteReserve: string;
  readonly lpTokenSupply: string | null;
  readonly feeBps: string | null;
  readonly swapCount: number;
  readonly baseVolume: string;
  readonly quoteVolume: string;
  readonly baseFees: string | null;
  readonly quoteFees: string | null;
}

/** Internal identity makes materialization idempotent across retries and restarts. */
export interface MarketEvent extends MarketPoint {
  readonly settlementId: string;
  readonly updateId: string;
  readonly knownFeeSwapCount: number;
}

export interface MarketHistory {
  readonly poolId: string;
  readonly items: readonly MarketPoint[];
  readonly nextCursor: string | null;
}

/** A seven-day price series with the latest observed price in each occupied UTC hour. */
export interface MarketSparkline {
  readonly poolId: string;
  readonly from: string;
  readonly to: string;
  readonly items: readonly { readonly at: string; readonly spotPrice: string }[];
}

export const SPARKLINE_WINDOW_MS = 7 * 86_400_000;

export interface WindowTotals {
  readonly swapCount: number;
  readonly knownFeeSwapCount: number;
  readonly baseVolume: string;
  readonly quoteVolume: string;
  readonly baseFees: string | null;
  readonly quoteFees: string | null;
}

export interface MarketCoverage {
  readonly source: 'VENUE_CONFIRMED_SETTLEMENTS';
  readonly historySince: string | null;
  readonly lastConfirmedAt: string | null;
  readonly settlementCount: number;
  readonly backfillPending: boolean;
}

export interface MarketSummary {
  readonly poolId: string;
  readonly name: string;
  readonly baseInstrument: Instrument;
  readonly quoteInstrument: Instrument;
  readonly baseReserve: string;
  readonly quoteReserve: string;
  readonly lpTokenSupply: string;
  readonly feeBps: string;
  /** Quote units per base unit; null for an empty pool. */
  readonly spotPrice: string | null;
  readonly stateId: string;
  readonly asOf: string;
  readonly pricing: { readonly base: PriceView; readonly quote: PriceView };
  readonly tvlUsd: string | null;
  readonly window24h: WindowTotals & {
    readonly from: string;
    readonly to: string;
    /** Token totals are revalued at the explicitly reported current USD prices. */
    readonly valuationBasis: 'CURRENT_PRICES';
    readonly volumeUsd: string | null;
    readonly feesUsd: string | null;
  };
  /** Percent: 24-hour fees / current TVL × 365 × 100, without compounding. */
  readonly aprEstimated: string | null;
  readonly coverage: MarketCoverage;
}

export type CachedMarketSummary = Pick<MarketSummary, 'poolId' | 'stateId' | 'asOf' | 'pricing' | 'tvlUsd'> & {
  /** Catalogue state captured before the live ledger read. */
  readonly catalogueStateIdAtRead?: string;
};

/** Catalogue metadata and a still-valid TVL from the worker's saved summary. */
export interface MarketPreview {
  readonly poolId: string;
  readonly baseInstrument: Instrument;
  readonly quoteInstrument: Instrument;
  readonly feeBps: string;
  readonly tvlUsd: string | null;
  readonly asOf: string | null;
}

export interface MarketRepository {
  poolIds(): Promise<readonly string[]>;
  /** Reads the saved catalogue without requiring a live operator or ledger connection. */
  pool(poolId: string): Promise<PoolDetail>;
  materialize(pool: PoolDetail): Promise<{ readonly inserted: number; readonly pending: boolean }>;
  window(poolId: string, from: string, to: string): Promise<WindowTotals>;
  coverage(poolId: string): Promise<Omit<MarketCoverage, 'source' | 'backfillPending'>>;
  savePrice(price: UsdPrice): Promise<void>;
  lastPrice(instrument: Instrument, at: string, source: string): Promise<UsdPrice | null>;
  saveSummary(summary: MarketSummary, catalogueStateIdAtRead: string): Promise<void>;
  cachedSummary(poolId: string): Promise<CachedMarketSummary | null>;
  history(poolId: string, before: string | null, limit: number): Promise<MarketHistory>;
  sparkline(poolId: string, from: string, to: string): Promise<MarketSparkline>;
}
