import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OnboardingStore } from '../../../src/onboarding/store.js';
import type { Database } from '../../../src/platform/database.js';
import { PartiesDouble } from './progress.js';

interface CatalogueRow {
  poolId: string;
  name: string;
  paused_at: string | null;
  settings: string | null;
  updated_at: string;
  market_snapshot: string | null;
  market_updated_at: string | null;
}

const PAIR = {
  baseInstrumentId: { admin: 'btc-issuer::1220btc', id: 'BTC' },
  quoteInstrumentId: { admin: 'eth-issuer::1220eth', id: 'ETH' },
};

function settings(lpTokenSupply: string, reserves?: { baseReserve: string; quoteReserve: string }) {
  return JSON.stringify({ ...PAIR, lpTokenSupply, ...reserves });
}

describe('saved pool catalogue liquidity', () => {
  let row: CatalogueRow;
  let database: Kysely<Database>;
  let store: OnboardingStore;
  let queries: CompiledQuery[];

  beforeEach(() => {
    row = {
      poolId: 'pool',
      name: 'BTC / ETH',
      paused_at: null,
      settings: settings('0'),
      updated_at: '2026-10-10 12:00:00.000001+00',
      market_snapshot: null,
      market_updated_at: null,
    };
    queries = [];
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      // Return stored evidence through Kysely's result boundary; no query-builder methods are mocked.
      plugins: [
        {
          transformQuery: ({ node }) => node,
          transformResult: ({ result }) => Promise.resolve({ ...result, rows: [{ ...row }] }),
        },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    store = new OnboardingStore(database, new PartiesDouble(), 'dex-package');
  });

  afterEach(async () => database.destroy());

  it('keeps zero LP supply distinct from a missing snapshot in a single catalogue query', async () => {
    expect(await store.pools()).toEqual([
      { poolId: row.poolId, name: row.name, paused: false, pausedAt: null, hasLiquidity: false, instrumentPair: PAIR },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('left join "market_pool_summaries" as "m"');
    expect(queries[0]?.parameters).toEqual(['dex-package', true]);
  });

  it.each(['0', '0.0000000000'])('recognizes empty LP supply %s', async (supply) => {
    row.settings = settings(supply, { baseReserve: '1', quoteReserve: '1' });
    expect((await store.pools())[0]?.hasLiquidity).toBe(false);
  });

  it.each(['0.0000000001', '9999999999999999999999999999.9999999999'])(
    'recognizes exact positive LP supply %s independently of reserves',
    async (supply) => {
      row.settings = settings(supply, { baseReserve: '0', quoteReserve: '0' });
      expect((await store.pools())[0]?.hasLiquidity).toBe(true);
    },
  );

  it('preserves a Numeric 10 literal without rounding through a JavaScript number', async () => {
    row.settings = settings('9999999999999999999999999999.9999999999').replace(
      '"lpTokenSupply":"9999999999999999999999999999.9999999999"',
      '"lpTokenSupply":9999999999999999999999999999.9999999999',
    );
    expect((await store.pools())[0]?.hasLiquidity).toBe(true);
  });

  it('does not turn missing catalogue and market snapshots into an empty pool', async () => {
    row.settings = null;
    expect((await store.pools())[0]?.hasLiquidity).toBeNull();
    expect((await store.pools())[0]?.instrumentPair).toBeNull();
  });

  it('uses an available market snapshot when catalogue settings are missing', async () => {
    row.settings = null;
    row.market_snapshot = JSON.stringify({
      baseInstrument: PAIR.baseInstrumentId,
      quoteInstrument: PAIR.quoteInstrumentId,
      lpTokenSupply: '0.0000000001',
    });
    row.market_updated_at = '2026-10-10 11:00:00+00';
    expect((await store.pools())[0]?.hasLiquidity).toBe(true);
    expect((await store.pools())[0]?.instrumentPair).toEqual(PAIR);
  });

  it('uses a newer market snapshot after a deposit without opening pool details', async () => {
    row.market_snapshot = '{"lpTokenSupply":"0.0000000001"}';
    row.market_updated_at = '2026-10-10 12:00:00.000002+00';
    expect((await store.pools())[0]?.hasLiquidity).toBe(true);
  });

  it('keeps newer catalogue evidence when the market snapshot still shows liquidity', async () => {
    row.market_snapshot = '{"lpTokenSupply":"1"}';
    row.market_updated_at = '2026-10-10 12:00:00+00';
    expect((await store.pools())[0]?.hasLiquidity).toBe(false);
  });

  it('uses market evidence at the same persisted timestamp', async () => {
    row.market_snapshot = '{"lpTokenSupply":"1"}';
    row.market_updated_at = row.updated_at;
    expect((await store.pools())[0]?.hasLiquidity).toBe(true);
  });

  it('keeps pause independent of positive cached liquidity', async () => {
    row.settings = settings('1');
    row.paused_at = '2026-10-10 12:00:01+00';
    expect((await store.pools())[0]).toMatchObject({
      hasLiquidity: true,
      paused: true,
      pausedAt: '2026-10-10T12:00:01Z',
    });
  });

  it('uses saved instrument identities independently of an editable pool name', async () => {
    row.name = 'Pool 70932b41-a5bc-49a5-bb4e-6489a6cd5ba3';
    expect((await store.pools())[0]?.instrumentPair).toEqual(PAIR);
    expect(queries).toHaveLength(1);
  });

  it('keeps catalogue instrument identities when the newer market payload is used for liquidity', async () => {
    row.market_snapshot = JSON.stringify({
      baseInstrument: { admin: 'another-issuer', id: 'UNRELATED' },
      quoteInstrument: { admin: 'another-issuer', id: 'OTHER' },
      lpTokenSupply: '1',
    });
    row.market_updated_at = '2026-10-10 12:00:00.000002+00';
    expect((await store.pools())[0]).toMatchObject({ hasLiquidity: true, instrumentPair: PAIR });
  });

  it('rejects a malformed saved instrument instead of deriving one from the pool name', async () => {
    row.settings = JSON.stringify({ ...PAIR, baseInstrumentId: { id: 'BTC' }, lpTokenSupply: '1' });
    await expect(store.pools()).rejects.toThrow('Stored pool instruments is invalid');
  });

  it.each([
    '{}',
    '{"lpTokenSupply":null}',
    '{"lpTokenSupply":"-1"}',
    '{"lpTokenSupply":"1e-10"}',
    '{"lpTokenSupply":"0.00000000001"}',
    '{"lpTokenSupply":"10000000000000000000000000000"}',
  ])('rejects malformed saved liquidity %s instead of labelling it empty', async (settings) => {
    row.settings = settings;
    await expect(store.pools()).rejects.toThrow('Stored pool liquidity is invalid');
  });
});
