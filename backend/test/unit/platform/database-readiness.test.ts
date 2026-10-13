import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseReady, type Database } from '../../../src/platform/database.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Controls acquisition and query completion at Kysely's driver boundary. */
class ReadinessDriver extends DummyDriver {
  readonly queries: CompiledQuery[] = [];
  acquisition = Promise.resolve();
  query = Promise.resolve();
  acquisitionError: Error | undefined;
  queryError: Error | undefined;
  releases = 0;
  acquired = 0;
  cancellations = 0;
  readonly connection: DatabaseConnection = {
    executeQuery: async (query) => {
      this.queries.push(query);
      await this.query;
      if (this.queryError) throw this.queryError;
      return { rows: [] };
    },
    cancelQuery: () => {
      this.cancellations += 1;
      return Promise.resolve();
    },
    streamQuery() {
      throw new Error('Readiness does not stream queries');
    },
  };

  override async acquireConnection() {
    this.acquired += 1;
    await this.acquisition;
    if (this.acquisitionError) throw this.acquisitionError;
    return this.connection;
  }

  override releaseConnection() {
    this.releases += 1;
    return Promise.resolve();
  }
}

describe('database readiness', () => {
  let driver: ReadinessDriver;
  let db: Kysely<Database>;
  let deadlines: AbortController[];

  beforeEach(() => {
    driver = new ReadinessDriver();
    deadlines = [];
    // Control the standard timeout signal without waiting two seconds in each failure test.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) => {
      expect(milliseconds).toBe(2_000);
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (database) => new PostgresIntrospector(database),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
  });

  afterEach(async () => {
    await db.destroy();
    vi.restoreAllMocks();
  });

  it('uses the existing database pool and executes fresh SQL on every probe', async () => {
    await databaseReady(db);
    await databaseReady(db);
    expect(driver.queries.map((query) => [query.sql, query.parameters])).toEqual([
      ['SELECT 1', []],
      ['SELECT 1', []],
    ]);
    expect(driver.acquired).toBe(2);
    expect(driver.releases).toBe(2);
    expect(driver.cancellations).toBe(0);
  });

  it('reports a pool failure and can recover on the next probe', async () => {
    driver.acquisitionError = new Error('connection refused');
    await expect(databaseReady(db)).rejects.toThrow('connection refused');
    expect(driver.queries).toHaveLength(0);
    expect(driver.releases).toBe(0);
    driver.acquisitionError = undefined;
    await databaseReady(db);
    expect(driver.queries).toHaveLength(1);
    expect(driver.releases).toBe(1);
  });

  it('reports a failed query even after a successful probe and releases its connection', async () => {
    await databaseReady(db);
    driver.queryError = new Error('database is shutting down');
    await expect(databaseReady(db)).rejects.toThrow('database is shutting down');
    expect(driver.releases).toBe(2);
    driver.queryError = undefined;
    await databaseReady(db);
    expect(driver.releases).toBe(3);
  });

  it('times out while the pool is busy and releases a late connection without querying it', async () => {
    const queued = deferred();
    driver.acquisition = queued.promise;
    const probe = databaseReady(db);
    const rejected = expect(probe).rejects.toThrow('readiness timeout');
    await vi.waitFor(() => {
      expect(driver.acquired).toBe(1);
    });
    deadlines[0]?.abort(new Error('readiness timeout'));
    await rejected;
    expect(driver.queries).toHaveLength(0);
    expect(driver.releases).toBe(0);
    queued.resolve();
    await vi.waitFor(() => {
      expect(driver.releases).toBe(1);
    });
    expect(driver.queries).toHaveLength(0);
    await databaseReady(db);
    expect(driver.queries).toHaveLength(1);
    expect(driver.releases).toBe(2);
  });

  it('cancels an expired query and holds its connection until completion before reusing the pool', async () => {
    const running = deferred();
    driver.query = running.promise;
    const probe = databaseReady(db);
    const rejected = expect(probe).rejects.toThrow('readiness timeout');
    await vi.waitFor(() => {
      expect(driver.queries).toHaveLength(1);
    });
    deadlines[0]?.abort(new Error('readiness timeout'));
    await rejected;
    expect(driver.cancellations).toBe(1);
    expect(driver.releases).toBe(0);
    running.resolve();
    await vi.waitFor(() => {
      expect(driver.releases).toBe(1);
    });
    await databaseReady(db);
    expect(driver.queries).toHaveLength(2);
    expect(driver.releases).toBe(2);
    expect(driver.cancellations).toBe(1);
  });
});
