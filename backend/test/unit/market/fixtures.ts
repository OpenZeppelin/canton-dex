import type { Instrument } from '../../../src/tokens/model.js';
import type { PoolDetail } from '../../../src/pools/model.js';
import { NotFound } from '../../../src/platform/errors.js';
import { epochNanos } from '../../../src/platform/time.js';
import type {
  MarketCoverage,
  CachedMarketSummary,
  MarketHistory,
  MarketRepository,
  MarketSparkline,
  MarketSummary,
  UsdPrice,
  WindowTotals,
} from '../../../src/market/model.js';

export const BASE: Instrument = { admin: 'issuer', id: 'BASE' };
export const QUOTE: Instrument = { admin: 'issuer', id: 'QUOTE' };
export const NOW = '2026-10-10T12:00:00.000Z';
export const POOL: PoolDetail = {
  poolId: 'pool',
  name: 'BASE / QUOTE',
  paused: false,
  pausedAt: null,
  settings: {
    dvv: 'authority',
    baseInstrumentId: BASE,
    quoteInstrumentId: QUOTE,
    baseAccount: { owner: 'authority', provider: null, id: 'base-account' },
    quoteAccount: { owner: 'authority', provider: null, id: 'quote-account' },
    lpTokenInstrumentId: { admin: 'authority', id: 'lp:pool' },
    baseReserve: '2',
    quoteReserve: '100',
    lpTokenSupply: '10',
    initialRatio: '50',
    feeBps: '30',
  },
  configId: 'config',
  stateId: 'state',
  packageId: 'package',
  createdAt: NOW,
  updatedAt: NOW,
};

export function price(instrument: Instrument, usd: string): UsdPrice {
  return {
    instrument,
    usd,
    source: 'test-observation',
    observedAt: '2026-10-10T11:59:00Z',
    expiresAt: '2026-10-10T12:04:00Z',
  };
}

export class MemoryMarket implements MarketRepository {
  ids: readonly string[] = [POOL.poolId];
  catalogue = new Map([[POOL.poolId, POOL]]);
  pending = false;
  reads = 0;
  prices: UsdPrice[] = [];
  summaries: MarketSummary[] = [];
  cached: CachedMarketSummary | null = null;
  cachedSummaryCalls: string[] = [];
  totals: WindowTotals = {
    swapCount: 2,
    knownFeeSwapCount: 2,
    baseVolume: '2',
    quoteVolume: '20',
    baseFees: '0.006',
    quoteFees: '0.06',
  };
  historyCalls: { id: string; before: string | null; limit: number }[] = [];
  sparklineCalls: { id: string; from: string; to: string }[] = [];
  poolIds(): Promise<readonly string[]> {
    return Promise.resolve(this.ids);
  }
  pool(poolId: string): Promise<PoolDetail> {
    const pool = this.catalogue.get(poolId);
    return pool ? Promise.resolve(pool) : Promise.reject(new NotFound());
  }
  materialize(): Promise<{ inserted: number; pending: boolean }> {
    this.reads += 1;
    return Promise.resolve({ inserted: 0, pending: this.pending });
  }
  window(): Promise<WindowTotals> {
    return Promise.resolve(this.totals);
  }
  coverage(): Promise<Omit<MarketCoverage, 'source' | 'backfillPending'>> {
    return Promise.resolve({ historySince: '2026-10-09T12:00:00Z', lastConfirmedAt: NOW, settlementCount: 3 });
  }
  savePrice(observed: UsdPrice): Promise<void> {
    this.prices.push(observed);
    return Promise.resolve();
  }
  lastPrice(instrument: Instrument, at: string, source: string): Promise<UsdPrice | null> {
    return Promise.resolve(
      this.prices
        .filter(
          (item) =>
            item.instrument.admin === instrument.admin &&
            item.instrument.id === instrument.id &&
            item.source === source &&
            epochNanos(item.observedAt) <= epochNanos(at),
        )
        .sort((left, right) => Number(epochNanos(right.observedAt) - epochNanos(left.observedAt)))[0] ?? null,
    );
  }
  saveSummary(summary: MarketSummary): Promise<void> {
    this.summaries.push(summary);
    return Promise.resolve();
  }
  cachedSummary(poolId: string): Promise<CachedMarketSummary | null> {
    this.cachedSummaryCalls.push(poolId);
    return Promise.resolve(this.cached);
  }
  history(id: string, before: string | null, limit: number): Promise<MarketHistory> {
    this.historyCalls.push({ id, before, limit });
    return Promise.resolve({ poolId: id, items: [], nextCursor: null });
  }
  sparkline(id: string, from: string, to: string): Promise<MarketSparkline> {
    this.sparklineCalls.push({ id, from, to });
    return Promise.resolve({ poolId: id, from, to, items: [] });
  }
}
