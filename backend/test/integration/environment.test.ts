import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../../src/canton/contracts.js';
import { DEX_PACKAGE_ID, packageOf, Pool } from '../../src/canton/packages.js';
import { numericUnits } from '../../src/platform/decimal.js';
import { DevelopmentFixtures } from './support/fixtures.js';
import { at } from '../support/json.js';
import { backing, poolCatalog } from './support/pool-ledger.js';
import { scenario } from './support/scenario.js';

describe.runIf(scenario('environment'))('environment', () => {
  const fixtures = new DevelopmentFixtures();
  afterAll(() => fixtures.close());

  it('limits operator rights and keeps pool custody and reserves backed', async () => {
    const ledger = fixtures.operatorLedger();
    const runtimeRights = await fixtures.admin.rights(fixtures.config.operator.userId);
    expect(
      runtimeRights.some(
        (right) =>
          at(right, 'kind', 'ParticipantAdmin') !== undefined ||
          at(right, 'kind', 'CanReadAsAnyParty') !== undefined ||
          at(right, 'kind', 'CanExecuteAsAnyParty') !== undefined,
      ),
    ).toBe(false);
    const { party_id: authority } = await fixtures.db
      .selectFrom('fixture_parties')
      .select('party_id')
      .where('name', '=', 'dvv')
      .executeTakeFirstOrThrow();
    const operator = await ledger.primaryParty();
    const actAs = runtimeRights.flatMap((right) => {
      const party = at(right, 'kind', 'CanActAs', 'value', 'party');
      return typeof party === 'string' ? [party] : [];
    });
    expect(actAs).toEqual([operator]);
    const rows = await sql<{ pool_id: string; package_id: string; pair: string }>`
      SELECT p.*, t.pair FROM test_token_pools t JOIN pools p ON p.pool_id=t.pool_id
      WHERE p.active ORDER BY t.pair`.execute(fixtures.db);
    expect(rows.rows.length).toBeGreaterThan(0);
    const catalog = await poolCatalog(ledger, authority);
    const events = await ledger.activeContracts(operator, Pool);
    const { issuer_party_id: issuer } = await fixtures.db
      .selectFrom('test_token_configuration')
      .select('issuer_party_id')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    const readAs = runtimeRights.flatMap((right) => {
      const party = at(right, 'kind', 'CanReadAs', 'value', 'party');
      return typeof party === 'string' ? [party] : [];
    });
    expect(readAs).toContain(authority);
    expect(readAs).not.toContain(issuer);
    for (const row of rows.rows) {
      const event = events.find((candidate) => candidate.contractId === row.pool_id);
      if (!event) throw new Error(`Pool ${row.pool_id} is not active`);
      const sourcePackage = packageOf(event.templateId);
      expect(sourcePackage).toBe(DEX_PACKAGE_ID);
      expect(row.package_id).toBe(sourcePackage);
      const value = pool(event.createArgument);
      expect(value.dvv).toBe(authority);
      expect(value.venueOperator).toBe(operator);
      expect(event.signatories).toEqual([authority]);
      expect(event.observers).toContain(operator);
      expect(value.lpToken.instrument.admin).toBe(authority);
      expect(value.baseAccount.owner).toBe(authority);
      expect(value.quoteAccount.owner).toBe(authority);
      expect(value.baseAccount.provider).toBeNull();
      expect(value.quoteAccount.provider).toBeNull();
      expect(value.baseAccount.id.trim()).not.toBe('');
      expect(value.baseAccount.id).not.toBe(value.quoteAccount.id);
      expect(value.baseToken.instrument.admin).toBe(issuer);
      expect(value.quoteToken.instrument.admin).toBe(issuer);
      expect(`${value.baseToken.instrument.id}/${value.quoteToken.instrument.id}`).toBe(row.pair);
      const detail = catalog.find((candidate) => candidate.poolId === row.pool_id);
      if (!detail) throw new Error(`Pool ${row.pool_id} is missing from the catalog`);
      expect(detail.packageId).toBe(sourcePackage);
      expect(detail.settings.dvv).toBe(authority);
      expect(numericUnits(detail.settings.baseReserve)).toBeGreaterThan(0n);
      expect(numericUnits(detail.settings.quoteReserve)).toBeGreaterThan(0n);
      expect(numericUnits(detail.settings.lpTokenSupply)).toBeGreaterThan(0n);
      await backing(ledger, row.pool_id);
    }
    console.log('PASS environment: limited operator rights and backed pool custody on the ledger.');
  });
});
