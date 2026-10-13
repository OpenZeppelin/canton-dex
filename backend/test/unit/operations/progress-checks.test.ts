import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WalletRequestStore } from '../../../src/operations/requests.js';
import type { Database } from '../../../src/platform/database.js';
import { PoolStore } from '../../../src/pools/store.js';

const CHECKS = ['swap', 'liquidity', 'pools'] as const;

describe('concurrent progress checks', () => {
  let database: Kysely<Database>;
  let requests: WalletRequestStore;
  let pools: PoolStore;
  let queries: CompiledQuery[];
  let rows: { id: string }[];
  let completion: Promise<void>;
  let failure: Error | undefined;

  function check(kind: (typeof CHECKS)[number]): Promise<boolean> {
    return kind === 'pools' ? pools.hasPending() : requests.hasProgress(kind);
  }

  beforeEach(() => {
    queries = [];
    rows = [{ id: 'pending' }];
    completion = Promise.resolve();
    failure = undefined;
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      plugins: [
        {
          transformQuery: ({ node }) => node,
          transformResult: async ({ result }) => {
            await completion;
            if (failure) throw failure;
            return { ...result, rows };
          },
        },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    requests = new WalletRequestStore(database, 10);
    pools = new PoolStore(database);
  });

  afterEach(() => database.destroy());

  it.each(CHECKS)('shares the in-flight %s query and reads fresh state after completion', async (kind) => {
    const held = Promise.withResolvers<undefined>();
    completion = held.promise;
    const pending = Array.from({ length: 4 }, () => check(kind));
    await vi.waitFor(() => {
      expect(queries).toHaveLength(1);
    });
    held.resolve(undefined);
    expect(await Promise.all(pending)).toEqual([true, true, true, true]);

    rows = [];
    expect(await check(kind)).toBe(false);
    rows = [{ id: 'new-progress' }];
    expect(await check(kind)).toBe(true);
    expect(queries).toHaveLength(3);
  });

  it.each(CHECKS)('shares a rejected %s query and retries with a fresh query', async (kind) => {
    const held = Promise.withResolvers<undefined>();
    completion = held.promise;
    const rejected = Promise.allSettled(Array.from({ length: 4 }, () => check(kind)));
    await vi.waitFor(() => {
      expect(queries).toHaveLength(1);
    });
    failure = new Error('Database unavailable');
    held.resolve(undefined);
    expect(await rejected).toEqual(Array.from({ length: 4 }, () => ({ status: 'rejected', reason: failure })));

    failure = undefined;
    rows = [];
    expect(await check(kind)).toBe(false);
    expect(queries).toHaveLength(2);
  });

  it('keeps swap, liquidity and pool checks independent while they overlap', async () => {
    const held = Promise.withResolvers<undefined>();
    completion = held.promise;
    const pending = CHECKS.flatMap((kind) => [check(kind), check(kind)]);
    await vi.waitFor(() => {
      expect(queries).toHaveLength(3);
    });
    held.resolve(undefined);
    expect(await Promise.all(pending)).toEqual([true, true, true, true, true, true]);
    expect(queries.filter(({ sql }) => sql.includes("r.family='swap'"))).toHaveLength(1);
    expect(queries.filter(({ sql }) => sql.includes("r.family IN ('deposit','withdraw')"))).toHaveLength(1);
    expect(queries.filter(({ sql }) => sql.includes('"pool_proposals"'))).toHaveLength(1);
  });
});
