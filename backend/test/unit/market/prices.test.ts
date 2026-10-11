import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UsdPrice } from '../../../src/market/model.js';
import { ConfiguredPriceSource } from '../../../src/market/prices.js';
import type { MarketPricesConfig } from '../../../src/platform/config.js';

const BTC = { admin: 'issuer-btc::1220btc', id: 'BTC' };
const ETH = { admin: 'issuer-eth::1220eth', id: 'ETH' };
const NOW = '2026-10-10T12:00:00.000Z';
const MAX_AGE_MS = 300_000;
const SECONDS = Date.parse(NOW) / 1_000;
const CONFIG: MarketPricesConfig = {
  maxAgeMs: MAX_AGE_MS,
  coinGecko: {
    plan: 'demo',
    apiKey: 'configured-demo-key',
    mappings: [
      { instrument: BTC, coinId: 'bitcoin' },
      { instrument: ETH, coinId: 'ethereum' },
    ],
  },
};
const FIXTURE: UsdPrice = {
  instrument: BTC,
  usd: '60000',
  source: 'development-fixture',
  observedAt: '1970-01-01T00:00:00.000Z',
  expiresAt: '9999-12-31T23:59:59.999Z',
};
const STORED_PROVIDER: UsdPrice = {
  instrument: BTC,
  usd: '60000',
  source: 'coingecko:demo:bitcoin',
  observedAt: NOW,
  expiresAt: '2026-10-10T12:05:00.000Z',
};

function http(body: string, status = 200) {
  return vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }));
}

function providerPrice(usd: unknown, lastUpdated: unknown = SECONDS): string {
  return JSON.stringify({ bitcoin: { usd, last_updated_at: lastUpdated } });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('pricing without an external source', () => {
  it('leaves instruments unvalued instead of using fixed prices or symbol pegs', async () => {
    const request = http('{}');
    const source = new ConfiguredPriceSource({ maxAgeMs: MAX_AGE_MS }, request);
    for (const instrument of [BTC, ETH, { admin: 'local-faucet', id: 'USDC' }]) {
      expect(source.sourceId(instrument)).toBeNull();
      expect(await source.price(instrument, NOW)).toBeNull();
    }
    expect(source.restore(FIXTURE)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('CoinGecko instrument mappings', () => {
  it.each(['NaN', '1e1000000', '1e٢١٤٧٤٨٣٦٤٧', '١٠', '0.00000000001'])(
    'omits an unusable provider USD value %s',
    async (usd) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const source = new ConfiguredPriceSource(CONFIG, http(providerPrice(usd)));
      expect(await source.price(BTC, NOW)).toBeNull();
    },
  );

  it('batches simultaneous requests and preserves decimal text and provider times', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = http(
      `{"bitcoin":{"usd":123456789.1234567890,"last_updated_at":${String(SECONDS)}},` +
        `"ethereum":{"usd":0.0000001,"last_updated_at":${String(SECONDS - 60)}}}`,
    );
    const source = new ConfiguredPriceSource(CONFIG, request);
    const [btc, eth] = await Promise.all([source.price(BTC, NOW), source.price(ETH, NOW)]);
    expect(btc).toEqual({
      instrument: BTC,
      usd: '123456789.123456789',
      source: 'coingecko:demo:bitcoin',
      observedAt: NOW,
      expiresAt: '2026-10-10T12:05:00.000Z',
    });
    expect(eth?.usd).toBe('0.0000001');
    expect(eth?.observedAt).toBe('2026-10-10T11:59:00.000Z');
    expect(request).toHaveBeenCalledTimes(1);
    const [url, options] = request.mock.calls[0] ?? [];
    expect(url).toEqual(
      new URL(
        'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin%2Cethereum&vs_currencies=usd&include_last_updated_at=true&precision=10',
      ),
    );
    expect(options).toMatchObject({ headers: { 'x-cg-demo-api-key': 'configured-demo-key' }, redirect: 'error' });
  });

  it('does not infer a mapping from a matching symbol or instrument ID', async () => {
    const request = http(providerPrice(60_000));
    const source = new ConfiguredPriceSource(CONFIG, request);
    expect(await source.price({ admin: 'local-faucet', id: 'BTC' }, NOW)).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it('does not backdate current provider quotes into historical events', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const source = new ConfiguredPriceSource(CONFIG, http(providerPrice(60_000)));
    expect(await source.price(BTC, '2026-10-10T11:59:59.999Z')).toBeNull();
  });

  it.each([
    ['stale timestamp', 60_000, SECONDS - MAX_AGE_MS / 1_000 - 1],
    ['future timestamp', 60_000, SECONDS + 1],
    ['missing timestamp', 60_000, undefined],
    ['fractional timestamp', 60_000, SECONDS + 0.5],
    ['zero price', 0, SECONDS],
    ['negative price', -1, SECONDS],
    ['missing price', null, SECONDS],
    ['unsupported precision', 1e-11, SECONDS],
  ])('omits %s', async (_name, usd, timestamp) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const body = timestamp === undefined ? JSON.stringify({ bitcoin: { usd } }) : providerPrice(usd, timestamp);
    const source = new ConfiguredPriceSource(CONFIG, http(body));
    expect(await source.price(BTC, NOW)).toBeNull();
  });

  it.each(['{}', 'null', '[]', 'invalid JSON'])('tolerates an unusable response %s', async (body) => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    expect(await new ConfiguredPriceSource(CONFIG, http(body)).price(BTC, NOW)).toBeNull();
  });

  it('returns unavailable after an HTTP failure and shares the retry interval', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = http('{}', 429);
    const source = new ConfiguredPriceSource(CONFIG, request);
    expect(await source.price(BTC, NOW)).toBeNull();
    expect(await source.price(ETH, NOW)).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('returns unavailable after a network timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Timed out'));
    expect(await new ConfiguredPriceSource(CONFIG, request).price(BTC, NOW)).toBeNull();
  });

  it('refreshes quotes once the request cache interval passes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = http(providerPrice(60_000));
    const source = new ConfiguredPriceSource(CONFIG, request);
    expect((await source.price(BTC, NOW))?.usd).toBe('60000');
    vi.setSystemTime(Date.parse(NOW) + 60_000);
    request.mockResolvedValueOnce(new Response(providerPrice(61_000, SECONDS + 60)));
    expect((await source.price(BTC, new Date().toISOString()))?.usd).toBe('61000');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('never returns an expired cached quote while the provider is down', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = http(providerPrice(60_000));
    const source = new ConfiguredPriceSource(CONFIG, request);
    await source.price(BTC, NOW);
    vi.setSystemTime(Date.parse(NOW) + MAX_AGE_MS + 1);
    request.mockRejectedValueOnce(new Error('Provider unavailable'));
    expect(await source.price(BTC, new Date().toISOString())).toBeNull();
  });

  it('uses the pro endpoint and header only for the pro plan', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = http(providerPrice(60_000));
    const provider = CONFIG.coinGecko;
    if (provider === undefined) throw new Error('Missing test provider');
    const source = new ConfiguredPriceSource({ ...CONFIG, coinGecko: { ...provider, plan: 'pro' } }, request);
    await source.price(BTC, NOW);
    const [url, options] = request.mock.calls[0] ?? [];
    expect(url).toEqual(
      new URL(
        'https://pro-api.coingecko.com/api/v3/simple/price?ids=bitcoin%2Cethereum&vs_currencies=usd&include_last_updated_at=true&precision=10',
      ),
    );
    expect(options).toMatchObject({ headers: { 'x-cg-pro-api-key': 'configured-demo-key' } });
  });
});

describe('persisted price authorization', () => {
  it('rejects legacy fixture valuations regardless of their validity interval', () => {
    const source = new ConfiguredPriceSource({ maxAgeMs: MAX_AGE_MS });
    expect(source.restore(FIXTURE)).toBeNull();
  });

  it('does not authorize a stored fixture just because its instrument has a real provider mapping', () => {
    const source = new ConfiguredPriceSource(CONFIG);
    expect(source.restore(FIXTURE)).toBeNull();
    expect(source.restore({ ...FIXTURE, observedAt: NOW })).toBeNull();
  });

  it('rejects stored provider quotes when the provider or exact instrument mapping was removed', () => {
    expect(new ConfiguredPriceSource({ maxAgeMs: MAX_AGE_MS }).restore(STORED_PROVIDER)).toBeNull();
    const source = new ConfiguredPriceSource(CONFIG);
    expect(source.restore({ ...STORED_PROVIDER, instrument: { ...BTC, admin: 'another-issuer' } })).toBeNull();
    expect(source.restore({ ...STORED_PROVIDER, instrument: { ...BTC, id: 'another-token' } })).toBeNull();
  });

  it('rejects stored quotes when the mapped asset or provider plan changes', () => {
    const provider = CONFIG.coinGecko;
    if (provider === undefined) throw new Error('Missing test provider');
    const changedAsset = new ConfiguredPriceSource({
      ...CONFIG,
      coinGecko: { ...provider, mappings: [{ instrument: BTC, coinId: 'bitcoin-cash' }] },
    });
    const changedPlan = new ConfiguredPriceSource({ ...CONFIG, coinGecko: { ...provider, plan: 'pro' } });
    expect(changedAsset.sourceId(BTC)).toBe('coingecko:demo:bitcoin-cash');
    expect(changedPlan.sourceId(BTC)).toBe('coingecko:pro:bitcoin');
    expect(changedAsset.sourceId(ETH)).toBeNull();
    expect(changedAsset.restore(STORED_PROVIDER)).toBeNull();
    expect(changedPlan.restore(STORED_PROVIDER)).toBeNull();
    expect(new ConfiguredPriceSource(CONFIG).restore({ ...STORED_PROVIDER, source: 'coingecko:bitcoin' })).toBeNull();
  });

  it('caps stored validity when the current freshness policy is shorter', () => {
    const source = new ConfiguredPriceSource({ ...CONFIG, maxAgeMs: 60_000 });
    expect(source.restore(STORED_PROVIDER)?.expiresAt).toBe('2026-10-10T12:01:00.000Z');
  });

  it('does not extend a stored quote when the current freshness policy is longer', () => {
    const source = new ConfiguredPriceSource({ ...CONFIG, maxAgeMs: 600_000 });
    expect(source.restore(STORED_PROVIDER)).toEqual(STORED_PROVIDER);
  });

  it('retains authorized observations during provider outages, including expired metadata', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error('Provider unavailable'));
    const source = new ConfiguredPriceSource(CONFIG, request);
    expect(await source.price(BTC, NOW)).toBeNull();
    expect(source.restore(FIXTURE)).toBeNull();
    expect(source.restore(STORED_PROVIDER)).toEqual(STORED_PROVIDER);
    vi.setSystemTime(Date.parse(NOW) + MAX_AGE_MS + 1);
    expect(source.restore(STORED_PROVIDER)).toEqual(STORED_PROVIDER);
  });

  it.each([
    { ...STORED_PROVIDER, usd: '0' },
    { ...STORED_PROVIDER, observedAt: 'invalid-date' },
    { ...STORED_PROVIDER, expiresAt: 'invalid-date' },
    { ...STORED_PROVIDER, expiresAt: '2026-10-10T11:59:59.999Z' },
  ])('rejects an invalid persisted observation', (price) => {
    expect(new ConfiguredPriceSource(CONFIG).restore(price)).toBeNull();
  });
});
