import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqlFixtureStore } from '../../src/bootstrap/fixture-store.js';
import { DevelopmentFixtures } from '../../src/bootstrap/fixtures.js';
import { KeycloakFixtures } from '../../src/bootstrap/keycloak.js';
import { CantonAdmin } from '../../src/canton/admin.js';
import { ServiceCredentials } from '../../src/canton/credentials.js';
import { LedgerHttp, LedgerRejected } from '../../src/canton/http.js';
import { Ledger } from '../../src/canton/ledger.js';
import { GovernanceStore } from '../../src/governance/store.js';
import { LedgerUnavailable, Unavailable } from '../../src/platform/errors.js';
import type { PoolDetail, Terms } from '../../src/pools/model.js';
import type { PoolLedger } from '../../src/pools/ports.js';
import { PoolStore } from '../../src/pools/store.js';
import { PoolWorkflow } from '../../src/pools/workflow.js';
import { at } from '../support/json.js';
import { scratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const DATABASE_URL = process.env.DEX_SETTLEMENT_TEST_DATABASE_URL;
const TERMS: Terms = {
  dvv: 'dvv',
  baseInstrumentId: { admin: 'issuer', id: 'BTC' },
  quoteInstrumentId: { admin: 'issuer', id: 'USDC' },
  baseAccount: { owner: 'dvv', provider: null, id: 'base' },
  quoteAccount: { owner: 'dvv', provider: null, id: 'quote' },
  lpTokenInstrumentId: { admin: 'dvv', id: 'LP' },
  feeBps: '30',
  baseReserve: '100',
  quoteReserve: '200',
  lpTokenSupply: '100',
  initialRatio: '2',
};

describe.runIf(DATABASE_URL)('pool store', () => {
  let scratch: ScratchDatabase;

  beforeEach(async () => {
    scratch = await scratchDatabase(DATABASE_URL ?? '');
  });

  afterEach(() => scratch.drop());

  it('preserves a pool and its pause across schema initialization and ledger outages', async () => {
    // A current instant with microsecond digits, which the store keeps exactly.
    const now = new Date().toISOString().replace('Z', '456Z');
    await sql`INSERT INTO pools(pool_id,config_id,state_id,package_id,name,active,settings,created_at,updated_at)
      VALUES('pool','config','state','package','Test pool',true,${JSON.stringify(TERMS)}::jsonb,${now},${now})`.execute(
      scratch.db,
    );

    await scratch.initialize();
    await scratch.initialize();

    const expected: PoolDetail = {
      poolId: 'pool',
      name: 'Test pool',
      paused: false,
      pausedAt: null,
      settings: TERMS,
      configId: 'config',
      stateId: 'state',
      packageId: 'package',
      createdAt: now,
      updatedAt: now,
    };
    const store = new PoolStore(scratch.db);
    expect(await store.pool('pool', 'package')).toEqual(expected);
    expect(await store.pools('package')).toEqual([expected]);
    const { rows } = await sql<{ count: bigint }>`SELECT count(*) AS count FROM pools WHERE pool_id='pool'`.execute(
      scratch.db,
    );
    expect(rows).toEqual([{ count: 1n }]);

    const paused = await store.setPaused('pool', true, 'package');
    expect(paused.paused).toBe(true);
    expect(paused.pausedAt).not.toBeNull();
    expect((await store.setPaused('pool', true, 'package')).pausedAt).toBe(paused.pausedAt);
    await store.save({ ...expected, stateId: 'new-state' });
    await scratch.initialize();
    expect((await new PoolStore(scratch.reopen()).pool('pool', 'package')).pausedAt).toBe(paused.pausedAt);
    await expect(store.requireTrading('pool')).rejects.toMatchObject({ code: 'POOL_PAUSED' });
    expect(await store.setPaused('pool', false, 'package')).toMatchObject({ paused: false, pausedAt: null });
    await expect(store.requireTrading('pool')).resolves.toBeUndefined();

    await expect(
      new GovernanceStore(scratch.db).pause([
        { poolId: 'pool', currentOperator: 'old-operator', proposal: null },
        { poolId: 'missing', currentOperator: 'old-operator', proposal: null },
      ]),
    ).rejects.toThrow();
    expect((await store.pool('pool', 'package')).paused).toBe(false);
    expect(
      await scratch.db
        .selectFrom('pools')
        .select('operator_change_from')
        .where('pool_id', '=', 'pool')
        .executeTakeFirst(),
    ).toEqual({ operator_change_from: null });

    await store.beginOperatorChange('pool', 'old-operator');
    await store.beginOperatorChange('pool', 'old-operator');
    await expect(store.beginOperatorChange('pool', 'other-operator')).rejects.toMatchObject({
      code: 'OPERATOR_CHANGE_PENDING',
    });
    await store.save({ ...expected, configId: 'successor-config', stateId: 'new-state' });
    const restarted = new PoolStore(scratch.reopen());
    await expect(restarted.requireTrading('pool')).rejects.toMatchObject({ code: 'POOL_PAUSED' });
    await expect(restarted.setPaused('pool', false, 'package')).rejects.toMatchObject({
      code: 'OPERATOR_CHANGE_PENDING',
    });
    await scratch.db.updateTable('pools').set({ operator_change_from: null }).where('pool_id', '=', 'pool').execute();
    expect((await restarted.pool('pool', 'package')).paused).toBe(true);
    expect((await restarted.setPaused('pool', false, 'package')).paused).toBe(false);

    const identity = { userId: 'operator-user', clientId: 'operator-client', clientSecret: 'test' };
    const secrets = { dvvClientSecret: 'test', tokenIssuerClientSecret: 'test' };
    const url = new URL('http://unused.test');
    const http = new LedgerHttp(url);
    const adminLedger = Ledger.service(http, new ServiceCredentials(url, identity));
    const calls = vi.spyOn(adminLedger, 'call').mockImplementation((method, path) => {
      if (method === 'POST' && path === '/v2/users') {
        return Promise.reject(new LedgerRejected(409, undefined, 6, 'User exists'));
      }
      if (method === 'GET' && path.endsWith('/rights')) {
        return Promise.resolve({ rights: [{ kind: { CanReadAs: { value: { party: 'issuer' } } } }] });
      }
      if (method === 'GET') {
        const parties: Record<string, string> = {
          'operator-user': 'operator-party',
          dvv: 'dvv',
          'test-token-issuer-cip112': 'issuer',
        };
        return Promise.resolve({ user: { primaryParty: parties[path.slice('/v2/users/'.length)] } });
      }
      if ((method === 'POST' || method === 'PATCH') && path.endsWith('/rights')) return Promise.resolve({});
      throw new Error(`Unexpected identity change: ${method} ${path}`);
    });
    const admin = new CantonAdmin(adminLedger);
    const allocated = vi.spyOn(admin, 'ensureParty').mockResolvedValue('old-operator');
    const keycloak = new KeycloakFixtures(url, 'admin', 'test');
    const identities = vi
      .spyOn(keycloak, 'ledgerIdentity')
      .mockImplementation((name) => Promise.resolve({ userId: name, clientId: name, clientSecret: 'test' }));
    const fixtures = new DevelopmentFixtures(scratch.db, admin, keycloak, http, url);
    const actors = await fixtures.actors(identity, secrets);
    expect(actors.operator.party).toBe('operator-party');
    expect(allocated.mock.calls.map(([hint]) => hint).sort()).toEqual([
      'dex-dvv',
      'dex-operator',
      'dex-test-token-issuer-cip112',
    ]);
    expect(identities.mock.calls.map(([name]) => name).sort()).toEqual(['dvv', 'test-token-issuer-cip112']);
    expect((await fixtures.actors(identity, secrets)).operator.party).toBe('operator-party');
    const granted = calls.mock.calls.filter(
      ([method, path]) => method === 'POST' && path === '/v2/users/operator-user/rights',
    );
    expect(granted).toHaveLength(2);
    for (const call of granted) {
      expect(at(call[3], 'body', 'rights')).toEqual([
        { kind: { CanActAs: { value: { party: 'operator-party' } } } },
        { kind: { CanReadAs: { value: { party: 'dvv' } } } },
      ]);
    }
    const revoked = calls.mock.calls.filter(
      ([method, path]) => method === 'PATCH' && path === '/v2/users/operator-user/rights',
    );
    expect(revoked).toHaveLength(2);
    for (const call of revoked) {
      expect(at(call[3], 'body', 'rights')).toEqual([{ kind: { CanReadAs: { value: { party: 'issuer' } } } }]);
    }
    expect(
      await scratch.db.selectFrom('fixture_parties').selectAll().where('name', '=', 'operator').executeTakeFirst(),
    ).toMatchObject({ party_id: 'operator-party', ledger_user_id: identity.userId });
    await fixtures.account('operator', 'identity', 'operator', 'OPERATOR', actors.operator.party);
    await fixtures.account('dvv', 'identity', 'dvv', 'DVV', actors.dvv.party);
    await fixtures.account('dvv', 'identity', 'dvv', 'DVV', actors.dvv.party);
    await expect(fixtures.account('dvv', 'identity', 'dvv', 'DVV', 'different-party')).rejects.toThrow('another party');
    expect(
      await scratch.db.selectFrom('accounts').select(['subject', 'role', 'party_id']).orderBy('subject').execute(),
    ).toEqual([
      { subject: 'dvv', role: 'DVV', party_id: 'dvv' },
      { subject: 'operator', role: 'OPERATOR', party_id: 'operator-party' },
    ]);

    const fixtureStore = new SqlFixtureStore(scratch.db);
    const registry = {
      issuerPartyId: 'issuer',
      rulesId: 'rules',
      packageId: 'token-package',
      faucetFactoryId: 'old-faucet',
      rulesBlob: 'AQID',
      synchronizerId: 'synchronizer',
    };
    await fixtureStore.saveConfiguration(registry);
    await fixtureStore.saveConfiguration({ ...registry, faucetFactoryId: 'successor-faucet' });
    expect((await fixtureStore.savedConfiguration())?.faucetFactoryId).toBe('successor-faucet');
    expect((await restarted.pool('pool', 'package')).configId).toBe('successor-config');

    const readPools = vi.fn<PoolLedger['pools']>().mockRejectedValue(new LedgerUnavailable('Participant offline'));
    const ledger: PoolLedger = {
      packageId: 'package',
      pools: readPools,
      operator: vi.fn(),
      offset: vi.fn(),
      factory: vi.fn(),
      propose: vi.fn(),
      withdraw: vi.fn(),
      recover: vi.fn(),
    };
    const workflow = new PoolWorkflow(store, ledger, { instruments: vi.fn() }, { info: vi.fn(), warn: vi.fn() });
    expect(await workflow.pools()).toEqual(await store.pools('package'));
    const pausedAgain = await store.setPaused('pool', true, 'package');
    expect(await workflow.pools()).toEqual([pausedAgain]);

    // Persisted pools cannot hide invalid ledger data or an unavailable empty catalogue.
    readPools.mockRejectedValueOnce(new Error('Invalid pool data'));
    await expect(workflow.pools()).rejects.toBeInstanceOf(Unavailable);
    await expect(workflow.pool('pool')).rejects.toBeInstanceOf(Unavailable);
    await scratch.db.updateTable('pools').set({ active: false }).execute();
    await expect(workflow.pools()).rejects.toBeInstanceOf(Unavailable);
  });
});
