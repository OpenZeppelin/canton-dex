import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../../src/platform/database.js';
import {
  TokenRegistryStore,
  type RegistryContract,
  type RegistryDisclosure,
} from '../../../src/tokens/registry-store.js';

const ADMIN = 'issuer';
const FACTORY = 'allocation-factory';
const CONTRACT: RegistryContract = {
  templateId: 'package:Token:Factory',
  contractId: FACTORY,
  synchronizerId: 'synchronizer',
};
const SCOPE = 'from "token_registry_contracts" where "admin" = $1 and "contract_id" = $2';

describe('token registry disclosure SQL', () => {
  let database: Kysely<Database>;
  let store: TokenRegistryStore;
  let returnedRows: RegistryContract[];
  let queries: CompiledQuery[];

  beforeEach(() => {
    returnedRows = [CONTRACT];
    queries = [];
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      // Inspect the executed projection and scope without simulating SQL predicates.
      plugins: [
        {
          transformQuery: ({ node }) => node,
          transformResult: ({ result }) =>
            Promise.resolve({ ...result, rows: returnedRows.map((row) => ({ ...row })) }),
        },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    store = new TokenRegistryStore(database);
  });

  afterEach(() => database.destroy());

  it('checks factory metadata without selecting its disclosure blob and retains issuer and contract scope', async () => {
    expect(await store.disclosureMetadata(ADMIN, FACTORY)).toEqual([CONTRACT]);

    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query?.sql).toBe(
      'select "template_id" as "templateId", "contract_id" as "contractId", "synchronizer_id" as "synchronizerId" ' +
        SCOPE,
    );
    expect(query?.parameters).toEqual([ADMIN, FACTORY]);
  });

  it('preserves the full Base64 disclosure payload for submission under the same scope', async () => {
    const disclosure: RegistryDisclosure = { ...CONTRACT, createdEventBlob: 'AQIDBA==' };
    returnedRows = [disclosure];

    const disclosures = await store.disclosures(ADMIN, FACTORY);

    expect(disclosures).toEqual([disclosure]);
    expect([...Buffer.from(disclosures[0]?.createdEventBlob ?? '', 'base64')]).toEqual([1, 2, 3, 4]);
    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query?.sql).toBe(
      'select "template_id" as "templateId", "contract_id" as "contractId", ' +
        '"created_event_blob" as "createdEventBlob", "synchronizer_id" as "synchronizerId" ' +
        SCOPE,
    );
    expect(query?.parameters).toEqual([ADMIN, FACTORY]);
  });
});
