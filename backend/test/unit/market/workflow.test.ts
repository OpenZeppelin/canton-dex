import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MarketWorkflow } from '../../../src/market/workflow.js';
import { ConfiguredPriceSource } from '../../../src/market/prices.js';
import type { PriceSource, UsdPrice } from '../../../src/market/model.js';
import { NotFound } from '../../../src/platform/errors.js';
import type { PoolDetail } from '../../../src/pools/model.js';
import { BASE, MemoryMarket, NOW, POOL, price, QUOTE } from './fixtures.js';

const restore = (price: UsdPrice) => price;

describe('pool market summaries', () => {
  let store: MemoryMarket;
  let prices: PriceSource;

  beforeEach(() => {
    store = new MemoryMarket();
    prices = {
      sourceId: () => 'test-observation',
      restore,
      price: (instrument) => Promise.resolve(price(instrument, instrument.id === BASE.id ? '10' : '1')),
    };
  });

  function workflow(readPool: (id: string) => Promise<PoolDetail> = () => Promise.resolve(POOL)) {
    return new MarketWorkflow(store, prices, readPool, () => Date.parse(NOW));
  }

  it('persists source metadata, current-price valuation and exact rolling metrics', async () => {
    const save = vi.spyOn(store, 'saveSummary');
    const summary = await workflow(() => {
      store.catalogue.set(POOL.poolId, { ...POOL, stateId: 'concurrent-state' });
      return Promise.resolve(POOL);
    }).summary(POOL.poolId);
    expect(summary.tvlUsd).toBe('120');
    expect(summary.spotPrice).toBe('50');
    expect(summary.window24h).toMatchObject({
      from: '2026-10-09T12:00:00.000Z',
      to: NOW,
      valuationBasis: 'CURRENT_PRICES',
      volumeUsd: '40',
      feesUsd: '0.12',
      knownFeeSwapCount: 2,
    });
    expect(summary.aprEstimated).toBe('36.5');
    expect(summary.pricing.base).toEqual({ status: 'FRESH', price: price(BASE, '10') });
    expect(store.summaries).toEqual([summary]);
    expect(save).toHaveBeenCalledWith(summary, POOL.stateId);
    expect(store.prices).toHaveLength(2);
    expect(summary.coverage.source).toBe('VENUE_CONFIRMED_SETTLEMENTS');
    for (const [baseReserve, quoteReserve, expected] of [
      ['3', '2', '0.6666666667'],
      ['2', '0.0000000001', '0.0000000001'],
    ] as const) {
      const rounded = await workflow(() =>
        Promise.resolve({ ...POOL, settings: { ...POOL.settings, baseReserve, quoteReserve } }),
      ).summary(POOL.poolId);
      expect(rounded.spotPrice).toBe(expected);
    }
  });

  it('does not infer USD from a quote instrument or return partial dollar totals', async () => {
    prices = {
      sourceId: () => 'test-observation',
      restore,
      price: (instrument) => Promise.resolve(instrument.id === QUOTE.id ? price(QUOTE, '1') : null),
    };
    const summary = await workflow().summary(POOL.poolId);
    expect(summary.pricing.base.status).toBe('MISSING');
    expect(summary.tvlUsd).toBeNull();
    expect(summary.window24h.volumeUsd).toBeNull();
    expect(summary.window24h.feesUsd).toBeNull();
    expect(summary.aprEstimated).toBeNull();
    expect(summary.window24h.baseVolume).toBe('2');
  });

  it('keeps stale source metadata but excludes it from USD estimates', async () => {
    store.prices = [{ ...price(BASE, '10'), expiresAt: '2026-10-10T11:59:59Z' }];
    prices = {
      sourceId: () => 'test-observation',
      restore,
      price: (instrument) => Promise.resolve(instrument.id === QUOTE.id ? price(QUOTE, '1') : null),
    };
    const summary = await workflow().summary(POOL.poolId);
    expect(summary.pricing.base).toMatchObject({ status: 'STALE', price: { usd: '10', source: 'test-observation' } });
    expect(summary.tvlUsd).toBeNull();
  });

  it('retains a still-valid observation through a transient source failure', async () => {
    const mappings = [
      { instrument: BASE, coinId: 'bitcoin' },
      { instrument: QUOTE, coinId: 'usd-coin' },
    ];
    store.prices = mappings.flatMap(({ instrument, coinId }) => {
      const saved = { ...price(instrument, instrument.id === BASE.id ? '10' : '1'), source: `coingecko:pro:${coinId}` };
      return [
        saved,
        { ...saved, source: `coingecko:demo:${coinId}`, usd: '999' },
        { ...saved, source: 'coingecko:pro:previous-mapping', observedAt: '2026-10-10T11:59:30Z', usd: '999' },
        { ...saved, observedAt: '2026-10-10T12:01:00Z', usd: '999' },
      ];
    });
    const read = vi.spyOn(store, 'lastPrice');
    prices = new ConfiguredPriceSource(
      { maxAgeMs: 300_000, coinGecko: { plan: 'pro', apiKey: 'configured-test-key', mappings } },
      () => Promise.reject(new Error('Provider unavailable')),
    );
    expect((await workflow().summary(POOL.poolId)).tvlUsd).toBe('120');
    expect(read).toHaveBeenCalledWith(BASE, NOW, 'coingecko:pro:bitcoin');
    expect(read).toHaveBeenCalledWith(QUOTE, NOW, 'coingecko:pro:usd-coin');
  });

  it('keeps legacy demo observations for provenance while excluding them from new summaries', async () => {
    store.prices = [BASE, QUOTE].map((instrument) => ({
      ...price(instrument, instrument.id === BASE.id ? '10' : '1'),
      source: 'development-fixture',
      expiresAt: '9999-12-31T00:00:00Z',
    }));
    prices = new ConfiguredPriceSource({ maxAgeMs: 300_000 });
    const summary = await workflow().summary(POOL.poolId);
    expect(summary.pricing.base.status).toBe('MISSING');
    expect(summary.pricing.quote.status).toBe('MISSING');
    expect(summary.tvlUsd).toBeNull();
    expect(summary.window24h.volumeUsd).toBeNull();
    expect(summary.window24h.feesUsd).toBeNull();
    expect(summary.aprEstimated).toBeNull();
    expect(summary.baseReserve).toBe(POOL.settings.baseReserve);
    expect(summary.quoteReserve).toBe(POOL.settings.quoteReserve);
    expect(summary.spotPrice).toBe('50');
    expect(store.summaries).toEqual([summary]);
    expect(store.prices.map((observed) => observed.source)).toEqual(['development-fixture', 'development-fixture']);
  });

  it('rejects wrong-instrument and future observations before persisting them', async () => {
    prices = {
      sourceId: () => 'test-observation',
      restore,
      price: () => Promise.resolve(price({ admin: 'another-issuer', id: BASE.id }, '10')),
    };
    expect((await workflow().summary(POOL.poolId)).tvlUsd).toBeNull();
    expect(store.prices).toHaveLength(0);
    prices = {
      sourceId: () => 'test-observation',
      restore,
      price: (instrument) => Promise.resolve({ ...price(instrument, '10'), observedAt: '2026-10-10T12:01:00Z' }),
    };
    expect((await workflow().summary(POOL.poolId)).tvlUsd).toBeNull();
    expect(store.prices).toHaveLength(0);
  });

  it('keeps missing legacy execution fees distinct from zero', async () => {
    store.totals = { ...store.totals, knownFeeSwapCount: 1, baseFees: null, quoteFees: null };
    const summary = await workflow().summary(POOL.poolId);
    expect(summary.window24h.volumeUsd).toBe('40');
    expect(summary.window24h.feesUsd).toBeNull();
    expect(summary.aprEstimated).toBeNull();
    expect(summary.tvlUsd).toBe('120');
  });

  it('withholds rolling USD metrics while the historical backfill is incomplete', async () => {
    store.pending = true;
    const summary = await workflow().summary(POOL.poolId);
    expect(summary.coverage.backfillPending).toBe(true);
    expect(summary.window24h.volumeUsd).toBeNull();
    expect(summary.window24h.feesUsd).toBeNull();
    expect(summary.aprEstimated).toBeNull();
    expect(summary.tvlUsd).toBe('120');
  });

  it('does not publish an APR for zero TVL', async () => {
    const summary = await workflow(() =>
      Promise.resolve({
        ...POOL,
        settings: { ...POOL.settings, baseReserve: '0', quoteReserve: '0' },
      }),
    ).summary(POOL.poolId);
    expect(summary.spotPrice).toBeNull();
    expect(summary.tvlUsd).toBe('0');
    expect(summary.aprEstimated).toBeNull();
  });

  it('reads aggregate history without asking for USD prices', async () => {
    const source = vi.fn<PriceSource['price']>();
    prices = { sourceId: () => 'test-observation', restore, price: source };
    const page = await workflow().history(POOL.poolId, null, 25);
    expect(page).toEqual({ poolId: POOL.poolId, items: [], nextCursor: null });
    expect(store.historyCalls).toEqual([{ id: POOL.poolId, before: null, limit: 25 }]);
    expect(source).not.toHaveBeenCalled();
  });

  it('rejects invalid page sizes before refreshing a pool', () => {
    const read = vi.fn(() => Promise.resolve(POOL));
    for (const limit of [0, 101]) expect(() => workflow(read).history(POOL.poolId, null, limit)).toThrow();
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps unknown pools from creating materialized data', async () => {
    await expect(workflow(() => Promise.reject(new NotFound())).summary('unknown')).rejects.toBeInstanceOf(NotFound);
    expect(store.reads).toBe(0);
    expect(store.summaries).toHaveLength(0);
  });

  it('refreshes the other pools if one cannot be read', async () => {
    store.ids = ['unknown', POOL.poolId];
    const read = vi.fn((id: string) => (id === 'unknown' ? Promise.reject(new NotFound()) : Promise.resolve(POOL)));
    await expect(workflow(read).refreshAll()).rejects.toBeInstanceOf(AggregateError);
    expect(store.summaries).toHaveLength(1);
    expect(read.mock.calls.map(([id]) => id)).toEqual([POOL.poolId]);
  });

  it('shares one reader across a refresh and starts a fresh reader for the next pass', async () => {
    const other = { ...POOL, poolId: 'other' };
    store.ids = [POOL.poolId, other.poolId];
    store.catalogue.set(other.poolId, other);
    const individual = vi.fn(() => Promise.resolve(POOL));
    const readers = [
      vi.fn((id: string) => Promise.resolve(id === POOL.poolId ? POOL : other)),
      vi.fn((id: string) => Promise.resolve(id === POOL.poolId ? POOL : other)),
    ];
    let pass = 0;
    const begin = vi.fn(() => {
      const reader = readers[pass++];
      if (!reader) throw new Error('Unexpected refresh');
      return Promise.resolve(reader);
    });
    const market = new MarketWorkflow(store, prices, individual, () => Date.parse(NOW), begin);
    await market.refreshAll();
    await market.refreshAll();
    expect(begin).toHaveBeenCalledTimes(2);
    for (const reader of readers) expect(reader.mock.calls.map(([id]) => id)).toEqual(store.ids);
    expect(individual).not.toHaveBeenCalled();
    expect(store.summaries).toHaveLength(4);
    await market.summary(POOL.poolId);
    expect(individual).toHaveBeenCalledOnce();
    expect(begin).toHaveBeenCalledTimes(2);
  });

  it('does not start a ledger read when there are no active pools', async () => {
    store.ids = [];
    const read = vi.fn(() => Promise.resolve(POOL));
    const begin = vi.fn(() => Promise.resolve(read));
    await new MarketWorkflow(store, prices, read, () => Date.parse(NOW), begin).refreshAll();
    expect(begin).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['stateId', 'configId'] as const)(
    'rereads a pool when a shared snapshot disagrees with the current catalogue %s',
    async (field) => {
      const current = { ...POOL, [field]: 'changed', settings: { ...POOL.settings, baseReserve: '4' } };
      store.catalogue.set(POOL.poolId, current);
      const fresh = vi.fn(() => Promise.resolve(current));
      const shared = vi.fn(() => Promise.resolve(POOL));
      const market = new MarketWorkflow(
        store,
        prices,
        fresh,
        () => Date.parse(NOW),
        () => Promise.resolve(shared),
      );
      const save = vi.spyOn(store, 'saveSummary');
      await market.refreshAll();
      expect(shared).toHaveBeenCalledOnce();
      expect(fresh).toHaveBeenCalledWith(POOL.poolId);
      expect(store.summaries[0]?.baseReserve).toBe('4');
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ stateId: current.stateId }), current.stateId);
    },
  );

  it('continues the shared refresh after one pool fails and retries it on the next pass', async () => {
    const other = { ...POOL, poolId: 'other' };
    store.ids = [POOL.poolId, other.poolId];
    store.catalogue.set(other.poolId, other);
    const reader = vi.fn((id: string) =>
      id === POOL.poolId ? Promise.reject(new Error('Unavailable')) : Promise.resolve(other),
    );
    const begin = vi.fn(() => Promise.resolve(reader));
    const market = new MarketWorkflow(
      store,
      prices,
      () => Promise.resolve(POOL),
      () => Date.parse(NOW),
      begin,
    );
    await expect(market.refreshAll()).rejects.toBeInstanceOf(AggregateError);
    expect(store.summaries.map((summary) => summary.poolId)).toEqual([other.poolId]);
    reader.mockImplementation((id) => Promise.resolve(id === POOL.poolId ? POOL : other));
    await market.refreshAll();
    expect(store.summaries.map((summary) => summary.poolId)).toEqual([other.poolId, POOL.poolId, other.poolId]);
    expect(begin).toHaveBeenCalledTimes(2);
  });
});
