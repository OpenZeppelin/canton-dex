import { describe, expect, it } from 'vitest';
import { createDexClient } from '../../client.js';
import { jsonResponse, recordFetch } from '../../test-support.js';
import type {
  PoolMarketHistory,
  PoolMarketPreview,
  PoolMarketSparkline,
  PoolMarketSummary,
} from '../../types/market.js';

const POOL_ID = 'pool-btc-usdc';
const AS_OF = '2026-10-10T12:00:00Z';
const BASE_INSTRUMENT = { admin: 'issuer::1220issuer', id: 'BTC' };
const QUOTE_INSTRUMENT = { admin: 'issuer::1220issuer', id: 'USDC' };

const SUMMARY: PoolMarketSummary = {
  poolId: POOL_ID,
  name: 'BTC / USDC',
  baseInstrument: BASE_INSTRUMENT,
  quoteInstrument: QUOTE_INSTRUMENT,
  baseReserve: '5.0000000000',
  quoteReserve: '300000.0000000000',
  lpTokenSupply: '1224.7448713915',
  feeBps: '30.0000000000',
  spotPrice: '60000.0000000000',
  stateId: 'state-1',
  asOf: AS_OF,
  pricing: {
    base: {
      status: 'FRESH',
      price: {
        instrument: BASE_INSTRUMENT,
        usd: '60000.0000000000',
        source: 'fixture-prices',
        observedAt: AS_OF,
        expiresAt: '2026-10-10T12:05:00Z',
      },
    },
    quote: {
      status: 'FRESH',
      price: {
        instrument: QUOTE_INSTRUMENT,
        usd: '1.0000000000',
        source: 'fixture-prices',
        observedAt: AS_OF,
        expiresAt: '2026-10-10T12:05:00Z',
      },
    },
  },
  tvlUsd: '600000.0000000000',
  window24h: {
    from: '2026-10-09T12:00:00Z',
    to: AS_OF,
    valuationBasis: 'CURRENT_PRICES',
    swapCount: 10,
    knownFeeSwapCount: 10,
    baseVolume: '0.5000000000',
    quoteVolume: '0.0000000000',
    baseFees: '0.0015000000',
    quoteFees: '0.0000000000',
    volumeUsd: '30000.0000000000',
    feesUsd: '90.0000000000',
  },
  aprEstimated: '5.4750000000',
  coverage: {
    source: 'VENUE_CONFIRMED_SETTLEMENTS',
    historySince: '2026-10-01T12:00:00Z',
    lastConfirmedAt: '2026-10-10T11:59:00Z',
    settlementCount: 40,
    backfillPending: false,
  },
};

const HISTORY: PoolMarketHistory = {
  poolId: POOL_ID,
  items: [
    {
      at: '2026-10-10T11:59:00Z',
      spotPrice: '58819.5100786138',
      baseReserve: '5.0500000000',
      quoteReserve: '297038.5258970000',
      lpTokenSupply: '1224.7448713915',
      feeBps: '30.0000000000',
      swapCount: 1,
      baseVolume: '0.0500000000',
      quoteVolume: '0.0000000000',
      baseFees: '0.0001500000',
      quoteFees: '0.0000000000',
    },
  ],
  nextCursor: 'next-cursor',
};

function clientWith(body: unknown, token: string | null = 'caller-token') {
  const recorder = recordFetch(() => jsonResponse(200, body));
  const client = createDexClient({
    baseUrl: '/api',
    getAccessToken: () => token,
    fetchImpl: recorder.fetchImpl,
  });
  return { client, calls: recorder.calls };
}

describe('pool market data', () => {
  it('reads exact amounts, source metadata and journal coverage with the caller token', async () => {
    const { client, calls } = clientWith(SUMMARY);
    const controller = new AbortController();

    await expect(client.pools.market('pool a/b', { signal: controller.signal })).resolves.toEqual(SUMMARY);

    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/pools/pool%20a%2Fb/market',
      body: undefined,
      headers: { authorization: 'Bearer caller-token' },
      signal: controller.signal,
    });
  });

  it('preserves unavailable valuations and incomplete fee coverage', async () => {
    const unavailable: PoolMarketSummary = {
      ...SUMMARY,
      pricing: { ...SUMMARY.pricing, base: { status: 'MISSING', price: null } },
      tvlUsd: null,
      aprEstimated: null,
      window24h: {
        ...SUMMARY.window24h,
        knownFeeSwapCount: 0,
        baseFees: null,
        feesUsd: null,
        volumeUsd: null,
      },
      coverage: { ...SUMMARY.coverage, backfillPending: true },
    };
    const { client } = clientWith(unavailable);

    await expect(client.pools.market(POOL_ID)).resolves.toEqual(unavailable);
  });

  it('pages aggregate history with an opaque cursor, limit and abort signal', async () => {
    const { client, calls } = clientWith(HISTORY);
    const controller = new AbortController();
    const before = 'opaque+/=?cursor';

    await expect(
      client.pools.marketHistory('pool a/b', { before, limit: 25 }, { signal: controller.signal }),
    ).resolves.toEqual(HISTORY);

    const url = new URL(calls[0]!.url, 'https://dex.example');
    expect(url.pathname).toBe('/api/v1/pools/pool%20a%2Fb/market/history');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      before,
      limit: '25',
    });
    expect(calls[0]).toMatchObject({
      method: 'GET',
      body: undefined,
      headers: { authorization: 'Bearer caller-token' },
      signal: controller.signal,
    });
  });

  it('leaves history defaults to the backend and preserves an exhausted cursor', async () => {
    const history: PoolMarketHistory = {
      poolId: POOL_ID,
      items: [],
      nextCursor: null,
    };
    const { client, calls } = clientWith(history);

    await expect(client.pools.marketHistory(POOL_ID)).resolves.toEqual(history);

    expect(calls[0]?.url).toBe(`/api/v1/pools/${POOL_ID}/market/history`);
  });

  it('reads compact seven-day observations with the caller token and abort signal', async () => {
    const sparkline: PoolMarketSparkline = {
      poolId: POOL_ID,
      from: '2026-10-03T12:00:00Z',
      to: AS_OF,
      items: Array.from({ length: 169 }, (_, hour) => ({
        at: new Date(Date.parse('2026-10-03T12:00:00Z') + hour * 3_600_000).toISOString(),
        spotPrice: String(60000 + hour),
      })),
    };
    const { client, calls } = clientWith(sparkline);
    const controller = new AbortController();
    await expect(client.pools.marketSparkline('pool a/b', { signal: controller.signal })).resolves.toEqual(sparkline);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/pools/pool%20a%2Fb/market/sparkline',
      body: undefined,
      headers: { authorization: 'Bearer caller-token' },
      signal: controller.signal,
    });
  });

  it('preserves an empty sparkline window without filling missing hours', async () => {
    const sparkline: PoolMarketSparkline = { poolId: POOL_ID, from: AS_OF, to: AS_OF, items: [] };
    const { client } = clientWith(sparkline);
    await expect(client.pools.marketSparkline(POOL_ID)).resolves.toEqual(sparkline);
  });

  it('reads cached preview metadata with request options and escaped pool IDs', async () => {
    const preview: PoolMarketPreview = {
      poolId: POOL_ID,
      baseInstrument: BASE_INSTRUMENT,
      quoteInstrument: QUOTE_INSTRUMENT,
      feeBps: '30',
      tvlUsd: '600000.0000000000',
      asOf: AS_OF,
    };
    const { client, calls } = clientWith(preview);
    const controller = new AbortController();
    await expect(client.pools.marketPreview('pool a/b', { signal: controller.signal })).resolves.toEqual(preview);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/pools/pool%20a%2Fb/market/preview',
      body: undefined,
      headers: { authorization: 'Bearer caller-token' },
      signal: controller.signal,
    });
  });

  it('preserves unavailable cached TVL and a missing summary timestamp', async () => {
    const preview: PoolMarketPreview = {
      poolId: POOL_ID,
      baseInstrument: BASE_INSTRUMENT,
      quoteInstrument: QUOTE_INSTRUMENT,
      feeBps: '30',
      tvlUsd: null,
      asOf: null,
    };
    const { client } = clientWith(preview);
    await expect(client.pools.marketPreview(POOL_ID)).resolves.toEqual(preview);
  });

  it('consults the token provider separately for summary and history', async () => {
    let callsToProvider = 0;
    const recorder = recordFetch((call) => jsonResponse(200, call.url.endsWith('/history') ? HISTORY : SUMMARY));
    const client = createDexClient({
      baseUrl: '/api',
      getAccessToken: () => `caller-token-${++callsToProvider}`,
      fetchImpl: recorder.fetchImpl,
    });

    await client.pools.market(POOL_ID);
    await client.pools.marketHistory(POOL_ID);

    expect(recorder.calls.map((call) => call.headers.authorization)).toEqual([
      'Bearer caller-token-1',
      'Bearer caller-token-2',
    ]);
  });

  it.each(['summary', 'history', 'sparkline', 'preview'] as const)(
    'requires authentication for %s before dispatch',
    async (operation) => {
      const { client, calls } = clientWith(SUMMARY, null);
      const request =
        operation === 'summary'
          ? client.pools.market(POOL_ID)
          : operation === 'history'
            ? client.pools.marketHistory(POOL_ID)
            : operation === 'preview'
              ? client.pools.marketPreview(POOL_ID)
              : client.pools.marketSparkline(POOL_ID);

      await expect(request).rejects.toMatchObject({ kind: 'authentication' });
      expect(calls).toHaveLength(0);
    },
  );

  it.each(['summary', 'history', 'sparkline', 'preview'] as const)(
    'does not dispatch an already aborted %s request',
    async (operation) => {
      const { client, calls } = clientWith(SUMMARY);
      const controller = new AbortController();
      controller.abort();
      const options = { signal: controller.signal };
      const request =
        operation === 'summary'
          ? client.pools.market(POOL_ID, options)
          : operation === 'history'
            ? client.pools.marketHistory(POOL_ID, undefined, options)
            : operation === 'preview'
              ? client.pools.marketPreview(POOL_ID, options)
              : client.pools.marketSparkline(POOL_ID, options);

      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      expect(calls).toHaveLength(0);
    },
  );
});
