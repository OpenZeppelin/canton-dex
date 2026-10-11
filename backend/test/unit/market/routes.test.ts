import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Caller } from '../../../src/iam/authentication.js';
import { registerMarketRoutes } from '../../../src/market/routes.js';
import { MarketWorkflow } from '../../../src/market/workflow.js';
import { createServer } from '../../../src/platform/server.js';
import { BASE, MemoryMarket, NOW, POOL, price } from './fixtures.js';

const CALLER: Caller = {
  account: { id: 'account', issuer: 'issuer', subject: 'user', displayName: 'Trader', role: 'TRADER' },
  accessToken: 'token',
};

describe('market routes', () => {
  let app: FastifyInstance;
  let store: MemoryMarket;

  beforeEach(() => {
    store = new MemoryMarket();
    app = createServer();
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = CALLER;
      done();
    });
    const workflow = new MarketWorkflow(
      store,
      {
        sourceId: () => 'test-observation',
        restore: (price) => price,
        price: (instrument) => Promise.resolve(price(instrument, instrument.id === BASE.id ? '10' : '1')),
      },
      () => Promise.resolve(POOL),
      () => Date.parse(NOW),
    );
    registerMarketRoutes(app, workflow);
  });
  afterEach(() => app.close());

  it('returns only pool aggregates and explicit pricing metadata', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/pool/market' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ poolId: 'pool', tvlUsd: '120', aprEstimated: '36.5' });
    expect(response.body).not.toMatch(/"(?:trader|accountId|requestId|signature|fills)"/);
  });

  it('uses bounded paginated history and propagates its cursor', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/pools/pool/market/history' })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/pools/pool/market/history?before=opaque&limit=20' })).statusCode,
    ).toBe(200);
    expect(store.historyCalls).toEqual([
      { id: 'pool', before: null, limit: 50 },
      { id: 'pool', before: 'opaque', limit: 20 },
    ]);
  });

  it.each(['0', '101', 'wat', '1.5'])('rejects invalid history limit %s', async (limit) => {
    const response = await app.inject({ method: 'GET', url: `/v1/pools/pool/market/history?limit=${limit}` });
    expect(response.statusCode).toBe(400);
    expect(store.historyCalls).toHaveLength(0);
  });

  it('returns 404 for a pool absent from the saved catalogue', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/unknown/market/history' });
    expect(response.statusCode).toBe(404);
    expect(store.reads).toBe(0);
    expect(store.historyCalls).toHaveLength(0);
  });

  it('returns a fixed seven-day sparkline without caller-controlled pagination', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/pool/market/sparkline' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ poolId: 'pool', from: '2026-10-03T12:00:00.000Z', to: NOW, items: [] });
    expect(store.sparklineCalls).toEqual([{ id: 'pool', from: '2026-10-03T12:00:00.000Z', to: NOW }]);
    expect(store.historyCalls).toHaveLength(0);
  });

  it('does not create sparkline data for an unknown pool', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/unknown/market/sparkline' });
    expect(response.statusCode).toBe(404);
    expect(store.reads).toBe(0);
    expect(store.sparklineCalls).toHaveLength(0);
  });

  it('returns minimal saved preview metadata without refreshing market data', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/pool/market/preview' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      poolId: POOL.poolId,
      baseInstrument: POOL.settings.baseInstrumentId,
      quoteInstrument: POOL.settings.quoteInstrumentId,
      feeBps: '30',
      tvlUsd: null,
      asOf: null,
    });
    expect(store.cachedSummaryCalls).toEqual([POOL.poolId]);
    expect(store.reads).toBe(0);
    expect(store.prices).toHaveLength(0);
    expect(store.summaries).toHaveLength(0);
  });

  it('returns 404 for a preview outside the saved catalogue', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/pools/unknown/market/preview' });
    expect(response.statusCode).toBe(404);
    expect(store.cachedSummaryCalls).toHaveLength(0);
  });

  it.each(['sparkline', 'preview'])('requires a caller before reading %s data', async (path) => {
    const anonymous = createServer();
    anonymous.decorateRequest('caller', null);
    const workflow = new MarketWorkflow(
      store,
      { sourceId: () => null, price: () => Promise.resolve(null), restore: () => null },
      () => Promise.resolve(POOL),
    );
    registerMarketRoutes(anonymous, workflow);
    try {
      const response = await anonymous.inject({ method: 'GET', url: `/v1/pools/pool/market/${path}` });
      expect(response.statusCode).toBe(403);
      expect(store.reads).toBe(0);
      expect(store.sparklineCalls).toHaveLength(0);
      expect(store.cachedSummaryCalls).toHaveLength(0);
    } finally {
      await anonymous.close();
    }
  });
});
