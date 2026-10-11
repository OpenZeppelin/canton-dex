import { Mutex } from 'async-mutex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CachedMarketSummary, PriceSource } from '../../../src/market/model.js';
import { ConfiguredPriceSource } from '../../../src/market/prices.js';
import { MarketWorkflow } from '../../../src/market/workflow.js';
import { NotFound } from '../../../src/platform/errors.js';
import { BASE, MemoryMarket, NOW, POOL, price, QUOTE } from './fixtures.js';

const CACHED: CachedMarketSummary = {
  poolId: POOL.poolId,
  stateId: POOL.stateId,
  asOf: NOW,
  tvlUsd: '120',
  pricing: {
    base: { status: 'FRESH', price: price(BASE, '10') },
    quote: { status: 'FRESH', price: price(QUOTE, '1') },
  },
};

describe('saved market previews', () => {
  let store: MemoryMarket;
  let source: PriceSource;
  const livePool = vi.fn(() => Promise.reject(new Error('Ledger must not be read')));
  const livePrice = vi.fn<PriceSource['price']>(() => Promise.reject(new Error('Prices must not be fetched')));
  const restore = vi.fn<PriceSource['restore']>((saved) => saved);

  beforeEach(() => {
    store = new MemoryMarket();
    store.cached = structuredClone(CACHED);
    source = { sourceId: () => 'test-observation', price: livePrice, restore };
    vi.clearAllMocks();
  });
  afterEach(() => vi.restoreAllMocks());

  function workflow() {
    return new MarketWorkflow(store, source, livePool, () => Date.parse(NOW));
  }

  it('reads catalogue fee and saved TVL without ledger, network, locks or database writes', async () => {
    const materialize = vi.spyOn(store, 'materialize');
    const savePrice = vi.spyOn(store, 'savePrice');
    const saveSummary = vi.spyOn(store, 'saveSummary');
    const window = vi.spyOn(store, 'window');
    const lastPrice = vi.spyOn(store, 'lastPrice');
    const locks = vi.spyOn(Mutex.prototype, 'runExclusive');
    await expect(workflow().preview(POOL.poolId)).resolves.toEqual({
      poolId: POOL.poolId,
      baseInstrument: BASE,
      quoteInstrument: QUOTE,
      feeBps: '30',
      tvlUsd: '120',
      asOf: NOW,
    });
    expect(store.cachedSummaryCalls).toEqual([POOL.poolId]);
    expect(restore).toHaveBeenCalledTimes(2);
    for (const write of [materialize, savePrice, saveSummary, window, lastPrice, livePool, livePrice, locks]) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it('returns catalogue metadata before the worker has saved a summary', async () => {
    store.cached = null;
    await expect(workflow().preview(POOL.poolId)).resolves.toMatchObject({ feeBps: '30', tvlUsd: null, asOf: null });
    expect(restore).not.toHaveBeenCalled();
  });

  it('takes changed fees and instruments from the saved catalogue', async () => {
    store.catalogue.set(POOL.poolId, { ...POOL, settings: { ...POOL.settings, feeBps: '5' } });
    expect(await workflow().preview(POOL.poolId)).toMatchObject({
      feeBps: '5',
      baseInstrument: BASE,
      quoteInstrument: QUOTE,
    });
  });

  it.each(['stateId', 'poolId'] as const)('does not use TVL for a mismatched cached %s', async (field) => {
    store.cached = { ...CACHED, [field]: 'different' };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    expect(restore).not.toHaveBeenCalled();

    store.cached = { ...store.cached, catalogueStateIdAtRead: POOL.stateId };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBe(field === 'stateId' ? '120' : null);
    store.catalogue.set(POOL.poolId, { ...POOL, stateId: 'newer-catalogue-state' });
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    store.catalogue.set(POOL.poolId, { ...POOL, stateId: store.cached.stateId });
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBe(field === 'stateId' ? '120' : null);
  });

  it('does not use a summary timestamp from the future', async () => {
    store.cached = { ...CACHED, asOf: '2026-10-10T12:00:00.000000001Z' };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    expect(restore).not.toHaveBeenCalled();
  });

  it('rejects an expired USD observation with nanosecond precision', async () => {
    store.cached = {
      ...CACHED,
      pricing: {
        ...CACHED.pricing,
        base: { status: 'FRESH', price: { ...price(BASE, '10'), expiresAt: '2026-10-10T11:59:59.999999999Z' } },
      },
    };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it('rejects a future USD observation with nanosecond precision', async () => {
    store.cached = {
      ...CACHED,
      pricing: {
        ...CACHED.pricing,
        base: { status: 'FRESH', price: { ...price(BASE, '10'), observedAt: '2026-10-10T12:00:00.000000001Z' } },
      },
    };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it.each(['STALE', 'MISSING'] as const)('keeps a saved %s price unavailable', async (status) => {
    store.cached = { ...CACHED, pricing: { ...CACHED.pricing, base: { status, price: price(BASE, '10') } } };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it('rejects a price from another instrument admin', async () => {
    store.cached = {
      ...CACHED,
      pricing: { ...CACHED.pricing, base: { status: 'FRESH', price: price({ ...BASE, admin: 'other' }, '10') } },
    };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it('reapplies the active price-source policy without requesting new quotes', async () => {
    const request = vi.fn<typeof fetch>();
    source = new ConfiguredPriceSource(
      {
        maxAgeMs: 30_000,
        coinGecko: {
          plan: 'demo',
          apiKey: 'test-key',
          mappings: [
            { instrument: BASE, coinId: 'base' },
            { instrument: QUOTE, coinId: 'quote' },
          ],
        },
      },
      request,
    );
    store.cached = {
      ...CACHED,
      pricing: {
        base: { status: 'FRESH', price: { ...price(BASE, '10'), source: 'coingecko:demo:base' } },
        quote: { status: 'FRESH', price: { ...price(QUOTE, '1'), source: 'coingecko:demo:quote' } },
      },
    };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('checks future observation nanoseconds before the configured source truncates them', async () => {
    const request = vi.fn<typeof fetch>();
    source = new ConfiguredPriceSource(
      {
        maxAgeMs: 300_000,
        coinGecko: {
          plan: 'demo',
          apiKey: 'test-key',
          mappings: [
            { instrument: BASE, coinId: 'base' },
            { instrument: QUOTE, coinId: 'quote' },
          ],
        },
      },
      request,
    );
    const future = {
      ...price(BASE, '10'),
      source: 'coingecko:demo:base',
      observedAt: '2026-10-10T12:00:00.000000001Z',
    };
    store.cached = {
      ...CACHED,
      pricing: {
        base: { status: 'FRESH', price: future },
        quote: { status: 'FRESH', price: { ...price(QUOTE, '1'), source: 'coingecko:demo:quote' } },
      },
    };
    expect(source.restore(future)?.observedAt).toBe(NOW);
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('does not let source restoration extend an already-expired stored observation', async () => {
    source = {
      sourceId: () => 'test-observation',
      price: livePrice,
      restore: (saved) => ({ ...saved, expiresAt: '2026-10-10T12:05:00Z' }),
    };
    store.cached = {
      ...CACHED,
      pricing: {
        ...CACHED.pricing,
        base: {
          status: 'FRESH',
          price: { ...price(BASE, '10'), expiresAt: '2026-10-10T11:59:59.999999999Z' },
        },
      },
    };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it('keeps removed price mappings from reviving a persisted demo valuation', async () => {
    source = new ConfiguredPriceSource({ maxAgeMs: 300_000 });
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
  });

  it('keeps a missing saved TVL unavailable despite valid prices', async () => {
    store.cached = { ...CACHED, tvlUsd: null };
    expect((await workflow().preview(POOL.poolId)).tvlUsd).toBeNull();
    expect(store.summaries).toHaveLength(0);
  });

  it('checks saved pool existence before reading the cache', async () => {
    await expect(workflow().preview('unknown')).rejects.toBeInstanceOf(NotFound);
    expect(store.cachedSummaryCalls).toHaveLength(0);
  });
});
