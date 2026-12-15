import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../../../src/platform/database.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('database schema', () => {
  const app = useOnboardingApp();

  it('migrates a settlements table that an older backend created', async () => {
    const schema = `legacy_${randomUUID().replaceAll('-', '')}`;
    const kinds = await app.db.transaction().execute(async (trx) => {
      await trx.schema.createSchema(schema).execute();
      await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(trx);
      await sql`
        CREATE TABLE settlements (
          command_id UUID PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal')),
          pool_id TEXT NOT NULL,
          operator_party TEXT NOT NULL,
          begin_offset BIGINT NOT NULL CHECK (begin_offset >= 0),
          result JSONB
        )
      `.execute(trx);
      await ensureSchema(trx);
      await ensureSchema(trx);
      await trx
        .insertInto('settlements')
        .values({
          command_id: randomUUID(),
          kind: 'swap',
          pool_id: 'pool',
          operator_party: 'operator',
          begin_offset: '1',
          swap_input_allocation: 'input',
        })
        .execute();
      const rows = await trx.selectFrom('settlements').select(['kind', 'created_at']).execute();
      await trx.schema.dropSchema(schema).cascade().execute();
      return rows.map(({ kind, created_at }) => [kind, typeof created_at]);
    });
    expect(kinds).toEqual([['swap', 'string']]);
  });
});
