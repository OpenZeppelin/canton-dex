import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Selectable,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarketStore } from '../../../src/market/store.js';
import type { Database, MarketUsdPricesTable } from '../../../src/platform/database.js';
import { BASE, NOW, POOL, price, QUOTE } from './fixtures.js';

const SAVED = {
  poolId: POOL.poolId,
  stateId: POOL.stateId,
  asOf: NOW,
  tvlUsd: '120.00000000000000000001',
  pricing: {
    base: { status: 'FRESH', price: price(BASE, '10') },
    quote: { status: 'FRESH', price: price(QUOTE, '1') },
  },
};

describe('saved preview SQL', () => {
  let db: Kysely<Database>;
  let store: MarketStore;
  let rows: ({ payload: string } | Selectable<MarketUsdPricesTable>)[];
  let queries: CompiledQuery[];
  beforeEach(() => {
    rows = [{ payload: JSON.stringify(SAVED) }];
    queries = [];
    db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      plugins: [
        { transformQuery: ({ node }) => node, transformResult: ({ result }) => Promise.resolve({ ...result, rows }) },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    store = new MarketStore(db, () => Promise.resolve(POOL));
  });
  afterEach(() => db.destroy());

  it('reads only the requested summary and preserves exact stored amounts', async () => {
    await expect(store.cachedSummary(POOL.poolId)).resolves.toEqual(SAVED);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe('select "payload" from "market_pool_summaries" where "pool_id" = $1');
    expect(queries[0]?.parameters).toEqual([POOL.poolId]);
    const anchored = { ...SAVED, catalogueStateIdAtRead: 'prior-catalogue-state' };
    rows = [{ payload: JSON.stringify(anchored) }];
    await expect(store.cachedSummary(POOL.poolId)).resolves.toEqual(anchored);
    const savedPrice = price(BASE, '123456789.123456789');
    rows = [
      {
        admin: BASE.admin,
        instrument_id: BASE.id,
        source: savedPrice.source,
        usd: savedPrice.usd,
        observed_at: savedPrice.observedAt.replace('T', ' ').replace('Z', '+00'),
        expires_at: savedPrice.expiresAt.replace('T', ' ').replace('Z', '+00'),
      },
    ];
    await expect(store.lastPrice(BASE, NOW, savedPrice.source)).resolves.toEqual(savedPrice);
    expect(queries.at(-1)?.sql).toBe(
      'select * from "market_usd_prices" where "admin" = $1 and "instrument_id" = $2 and "source" = $3 and "observed_at" <= $4 order by "observed_at" desc limit $5',
    );
    expect(queries.at(-1)?.parameters).toEqual([BASE.admin, BASE.id, savedPrice.source, NOW, 1]);
  });

  it('returns null when there is no saved summary', async () => {
    rows = [];
    await expect(store.cachedSummary(POOL.poolId)).resolves.toBeNull();
  });

  it('decodes missing valuations and source prices without inventing defaults', async () => {
    rows = [
      {
        payload: JSON.stringify({
          ...SAVED,
          tvlUsd: null,
          pricing: { base: { status: 'MISSING', price: null }, quote: { status: 'MISSING', price: null } },
        }),
      },
    ];
    expect(await store.cachedSummary(POOL.poolId)).toMatchObject({
      tvlUsd: null,
      pricing: { base: { status: 'MISSING', price: null } },
    });
  });

  it.each([
    { ...SAVED, tvlUsd: '-1' },
    { ...SAVED, tvlUsd: 'NaN' },
    { ...SAVED, asOf: 'invalid' },
    { ...SAVED, stateId: null },
    { ...SAVED, pricing: { base: { status: 'bogus', price: null }, quote: SAVED.pricing.quote } },
  ])('rejects a malformed saved preview', async (invalid) => {
    rows = [{ payload: JSON.stringify(invalid) }];
    await expect(store.cachedSummary(POOL.poolId)).rejects.toThrow('Stored market summary is invalid');
  });
});
