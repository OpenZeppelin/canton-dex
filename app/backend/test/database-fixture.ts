import { Kysely, PostgresDialect } from 'kysely';
import type { Database } from '../src/platform/database.js';

export function createUnusedDatabase() {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: {
        options: {},
        connect: () => Promise.reject(new Error('Unexpected database access')),
        end: () => Promise.resolve(),
      },
    }),
  });
}
