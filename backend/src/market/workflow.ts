/** Refreshes aggregate pool history and explicitly sourced USD estimates. */
import { Mutex } from 'async-mutex';
import { divideHalfUp, plainAmount, trimmedText } from '../platform/decimal.js';
import { requirePageSize } from '../platform/request.js';
import { epochNanos } from '../platform/time.js';
import type { PoolDetail } from '../pools/model.js';
import { sameInstrument, type Instrument } from '../tokens/model.js';
import { annualizedApr, usdTotal } from './math.js';
import {
  SPARKLINE_WINDOW_MS,
  type MarketHistory,
  type MarketPreview,
  type MarketRepository,
  type MarketSparkline,
  type MarketSummary,
  type PriceSource,
  type PriceView,
  type UsdPrice,
} from './model.js';

const DAY_MS = 86_400_000;
type ReadPool = (poolId: string) => Promise<PoolDetail>;

interface PoolLock {
  readonly mutex: Mutex;
  users: number;
}

function validPrice(price: UsdPrice, instrument: Instrument): boolean {
  try {
    return (
      sameInstrument(price.instrument, instrument) &&
      price.source.trim().length > 0 &&
      plainAmount(price.usd, false) > 0n &&
      epochNanos(price.observedAt) <= epochNanos(price.expiresAt)
    );
  } catch {
    return false;
  }
}

function priceView(price: UsdPrice | null, at: string): PriceView {
  if (price === null) return { status: 'MISSING', price: null };
  const now = epochNanos(at);
  return {
    status: epochNanos(price.observedAt) <= now && now <= epochNanos(price.expiresAt) ? 'FRESH' : 'STALE',
    price,
  };
}

export class MarketWorkflow {
  private readonly locks = new Map<string, PoolLock>();

  constructor(
    private readonly store: MarketRepository,
    private readonly prices: PriceSource,
    private readonly readPool: ReadPool,
    private readonly clock: () => number = Date.now,
    private readonly beginPoolRead?: () => Promise<ReadPool>,
  ) {}

  private async withPoolLock<T>(poolId: string, run: () => Promise<T>): Promise<T> {
    let entry = this.locks.get(poolId);
    if (!entry) {
      entry = { mutex: new Mutex(), users: 0 };
      this.locks.set(poolId, entry);
    }
    // Count queued callers too, so cleanup cannot create a second lock while they wait.
    entry.users += 1;
    try {
      return await entry.mutex.runExclusive(run);
    } finally {
      entry.users -= 1;
      if (entry.users === 0) this.locks.delete(poolId);
    }
  }

  private async price(instrument: Instrument, at: string): Promise<PriceView> {
    let observed: UsdPrice | null;
    try {
      observed = await this.prices.price(instrument, at);
    } catch {
      observed = null;
    }
    if (observed !== null && validPrice(observed, instrument) && epochNanos(observed.observedAt) <= epochNanos(at)) {
      await this.store.savePrice(observed);
      return priceView(observed, at);
    }
    const source = this.prices.sourceId(instrument);
    const saved = source === null ? null : await this.store.lastPrice(instrument, at, source);
    return priceView(saved === null ? null : this.prices.restore(saved), at);
  }

  /** Each successful refresh also persists the summary used by operational inspection. */
  summary(poolId: string): Promise<MarketSummary> {
    return this.refresh(poolId, this.readPool);
  }

  private refresh(poolId: string, readPool: ReadPool): Promise<MarketSummary> {
    return this.withPoolLock(poolId, async () => {
      // A later catalogue change must invalidate a summary read from an earlier ledger offset.
      const catalogue = await this.store.pool(poolId);
      let pool = await readPool(poolId);
      // A shared snapshot can predate a catalogue refresh while this pool waits for its lock.
      if (readPool !== this.readPool && (pool.stateId !== catalogue.stateId || pool.configId !== catalogue.configId)) {
        pool = await this.readPool(poolId);
      }
      const materialized = await this.store.materialize(pool);
      const now = this.clock();
      const at = new Date(now).toISOString();
      const from = new Date(now - DAY_MS).toISOString();
      const [totals, coverage, base, quote] = await Promise.all([
        this.store.window(poolId, from, at),
        this.store.coverage(poolId),
        this.price(pool.settings.baseInstrumentId, at),
        this.price(pool.settings.quoteInstrumentId, at),
      ]);
      const baseUsd = base.status === 'FRESH' ? (base.price?.usd ?? null) : null;
      const quoteUsd = quote.status === 'FRESH' ? (quote.price?.usd ?? null) : null;
      const tvlUsd = usdTotal(pool.settings.baseReserve, pool.settings.quoteReserve, baseUsd, quoteUsd);
      const feesUsd =
        materialized.pending || totals.baseFees === null || totals.quoteFees === null
          ? null
          : usdTotal(totals.baseFees, totals.quoteFees, baseUsd, quoteUsd);
      const summary: MarketSummary = {
        poolId,
        name: pool.name,
        baseInstrument: pool.settings.baseInstrumentId,
        quoteInstrument: pool.settings.quoteInstrumentId,
        baseReserve: pool.settings.baseReserve,
        quoteReserve: pool.settings.quoteReserve,
        lpTokenSupply: pool.settings.lpTokenSupply,
        feeBps: pool.settings.feeBps,
        spotPrice:
          plainAmount(pool.settings.baseReserve, true) === 0n
            ? null
            : trimmedText(
                divideHalfUp(
                  plainAmount(pool.settings.quoteReserve, true),
                  plainAmount(pool.settings.baseReserve, true),
                ),
              ),
        stateId: pool.stateId,
        asOf: at,
        pricing: { base, quote },
        tvlUsd,
        window24h: {
          ...totals,
          from,
          to: at,
          valuationBasis: 'CURRENT_PRICES',
          feesUsd,
          volumeUsd: materialized.pending ? null : usdTotal(totals.baseVolume, totals.quoteVolume, baseUsd, quoteUsd),
        },
        aprEstimated: annualizedApr(feesUsd, tvlUsd),
        coverage: { ...coverage, source: 'VENUE_CONFIRMED_SETTLEMENTS', backfillPending: materialized.pending },
      };
      await this.store.saveSummary(summary, catalogue.stateId);
      return summary;
    });
  }

  history(poolId: string, before: string | null, limit: number): Promise<MarketHistory> {
    requirePageSize(limit);
    return this.withPoolLock(poolId, async () => {
      const pool = await this.store.pool(poolId);
      await this.store.materialize(pool);
      return this.store.history(poolId, before, limit);
    });
  }

  async sparkline(poolId: string): Promise<MarketSparkline> {
    await this.store.pool(poolId);
    const now = this.clock();
    return this.store.sparkline(poolId, new Date(now - SPARKLINE_WINDOW_MS).toISOString(), new Date(now).toISOString());
  }

  async preview(poolId: string): Promise<MarketPreview> {
    const pool = await this.store.pool(poolId);
    const saved = await this.store.cachedSummary(poolId);
    const at = new Date(this.clock()).toISOString();
    const currentState =
      saved !== null &&
      saved.poolId === pool.poolId &&
      (saved.stateId === pool.stateId || saved.catalogueStateIdAtRead === pool.stateId) &&
      epochNanos(saved.asOf) <= epochNanos(at);
    const fresh = (view: PriceView, instrument: Instrument): boolean => {
      if (
        view.status !== 'FRESH' ||
        view.price === null ||
        !validPrice(view.price, instrument) ||
        priceView(view.price, at).status !== 'FRESH'
      ) {
        return false;
      }
      const restored = this.prices.restore(view.price);
      return restored !== null && validPrice(restored, instrument) && priceView(restored, at).status === 'FRESH';
    };
    return {
      poolId,
      baseInstrument: pool.settings.baseInstrumentId,
      quoteInstrument: pool.settings.quoteInstrumentId,
      feeBps: pool.settings.feeBps,
      tvlUsd:
        currentState &&
        fresh(saved.pricing.base, pool.settings.baseInstrumentId) &&
        fresh(saved.pricing.quote, pool.settings.quoteInstrumentId)
          ? saved.tvlUsd
          : null,
      asOf: saved?.asOf ?? null,
    };
  }

  /** The worker refreshes active pools through the same summary path. */
  async refreshAll(): Promise<void> {
    const poolIds = await this.store.poolIds();
    if (poolIds.length === 0) return;
    const readPool = this.beginPoolRead === undefined ? this.readPool : await this.beginPoolRead();
    const failures: unknown[] = [];
    for (const poolId of poolIds) {
      try {
        await this.refresh(poolId, readPool);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Some pool market summaries could not refresh');
  }
}
