import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarketStore, SPOT_PRICE } from '../../../src/market/store.js';
import type { Database } from '../../../src/platform/database.js';
import { divideHalfUp, numericUnits, trimmedText } from '../../../src/platform/decimal.js';
import { POOL } from './fixtures.js';

const FROM = '2026-10-03T12:30:00.000Z';
const TO = '2026-10-10T12:30:00.000Z';
const HOUR_MS = 3_600_000;

describe('stored market sparkline SQL', () => {
  let database: Kysely<Database>;
  let store: MarketStore;
  let rows: { confirmed_at: string; spot_price: string }[];
  let queries: CompiledQuery[];

  beforeEach(() => {
    rows = [];
    queries = [];
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      // Inspect the compiled query and its output mapping; PostgreSQL executes its predicates.
      plugins: [
        {
          transformQuery: ({ node }) => node,
          transformResult: ({ result }) => Promise.resolve({ ...result, rows }),
        },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    store = new MarketStore(database, () => Promise.resolve(POOL));
  });
  afterEach(() => database.destroy());

  it('bounds hourly index reads to the requested seven-day window and pool', async () => {
    await store.sparkline('pool-other', FROM, TO);
    expect(queries).toHaveLength(1);
    const query = queries[0];
    expect(query?.parameters).toEqual([FROM, TO, 'pool-other', FROM, TO, SPOT_PRICE.source]);
    const text = query?.sql.replace(/\s+/g, ' ');
    expect(text).toContain("date_trunc('hour',$1::timestamptz AT TIME ZONE 'UTC')");
    expect(text).toContain("date_trunc('hour',$2::timestamptz AT TIME ZONE 'UTC')");
    expect(text).toContain('CROSS JOIN LATERAL');
    expect(text).toContain('WHERE e.pool_id=$3');
    expect(text).toContain("e.confirmed_at>=GREATEST(bucket.at AT TIME ZONE 'UTC',$4::timestamptz)");
    expect(text).toContain("e.confirmed_at<(bucket.at+interval '1 hour') AT TIME ZONE 'UTC'");
    expect(text).toContain('e.confirmed_at<=$5::timestamptz');
    expect(text).toContain('ORDER BY e.confirmed_at DESC,e.settlement_id DESC LIMIT 1');
    expect(text).toContain('ORDER BY point.confirmed_at');
  });

  it('filters null, malformed and nonpositive prices before selecting each hourly observation', async () => {
    await store.sparkline(POOL.poolId, FROM, TO);
    const text = queries[0]?.sql.replace(/\s+/g, ' ');
    expect(text).toContain(
      "CASE WHEN jsonb_typeof(e.payload->'spotPrice')='string' AND e.payload->>'spotPrice' ~ $6 THEN (e.payload->>'spotPrice')::numeric>0 ELSE false END ORDER BY",
    );
    const largeRatio = trimmedText(divideHalfUp(numericUnits('1500000000000000000'), numericUnits('0.0000000001')));
    expect(largeRatio).toBe('15000000000000000000000000000');
    expect(SPOT_PRICE.test(largeRatio)).toBe(true);
    expect(SPOT_PRICE.test('9'.repeat(38))).toBe(true);
    for (const invalid of ['9'.repeat(39), '1.00000000001', '-1', '1e29', '01']) {
      expect(SPOT_PRICE.test(invalid)).toBe(false);
    }
  });

  it('returns all 169 selected hourly observations without truncating to a history page', async () => {
    rows = Array.from({ length: 169 }, (_, hour) => ({
      confirmed_at: new Date(Date.parse(FROM) + hour * HOUR_MS).toISOString().replace('T', ' ').replace('Z', '+00'),
      spot_price: String(50 + hour),
    }));
    const series = await store.sparkline(POOL.poolId, FROM, TO);
    expect(series.items).toHaveLength(169);
    expect(series).toMatchObject({ poolId: POOL.poolId, from: FROM, to: TO });
    expect(series.items[0]).toEqual({ at: '2026-10-03T12:30:00Z', spotPrice: '50' });
    expect(series.items.at(-1)).toEqual({ at: '2026-10-10T12:30:00Z', spotPrice: '218' });
  });

  it('preserves actual microsecond timestamps and exact price strings', async () => {
    rows = [{ confirmed_at: '2026-10-04 14:13:22.123456+00', spot_price: '0.0000000001' }];
    expect((await store.sparkline(POOL.poolId, FROM, TO)).items).toEqual([
      { at: '2026-10-04T14:13:22.123456Z', spotPrice: '0.0000000001' },
    ]);
  });

  it('keeps an empty window empty', async () => {
    expect(await store.sparkline(POOL.poolId, FROM, TO)).toEqual({
      poolId: POOL.poolId,
      from: FROM,
      to: TO,
      items: [],
    });
  });

  it.each([
    ['2026-10-03T12:29:59.999999Z', TO],
    [TO, FROM],
  ])('rejects an oversized or reversed window before querying', async (from, to) => {
    await expect(store.sparkline(POOL.poolId, from, to)).rejects.toThrow('Invalid market sparkline window');
    expect(queries).toHaveLength(0);
  });
});
