import pg, { type QueryResultRow } from "pg";

export function databaseConfig(): pg.PoolConfig {
  return process.env.DEX_DATABASE_URL
    ? { connectionString: process.env.DEX_DATABASE_URL }
    : {
        host: process.env.DEX_DATABASE_HOST ?? "app-db",
        port: Number(process.env.DEX_DATABASE_PORT ?? "5432"),
        database: process.env.DEX_DATABASE_NAME ?? "dex",
        user: process.env.DEX_DATABASE_USER ?? "dex",
        password: process.env.DEX_DATABASE_PASSWORD ?? "dex-local",
      };
}

/** PostgreSQL starts every evidence query in a read-only transaction. */
export class Database {
  private readonly pool = new pg.Pool({
    ...databaseConfig(),
    options: "-c default_transaction_read_only=on",
    max: 4,
    statement_timeout: 10_000,
  });

  async rows<T extends QueryResultRow = QueryResultRow>(
    statement: string,
    values: readonly unknown[] = [],
  ): Promise<T[]> {
    return (await this.pool.query<T>(statement, [...values])).rows;
  }

  async one<T extends QueryResultRow = QueryResultRow>(
    statement: string,
    values: readonly unknown[] = [],
  ): Promise<T> {
    const rows = await this.rows<T>(statement, values);
    if (rows.length !== 1 || !rows[0])
      throw new Error(`Expected exactly one SQL row; received ${rows.length}`);
    return rows[0];
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}
