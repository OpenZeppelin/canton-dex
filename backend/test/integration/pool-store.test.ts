import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerUnavailable, Unavailable } from '../../src/platform/errors.js';
import type { PoolDetail, Terms } from '../../src/pools/model.js';
import type { PoolLedger } from '../../src/pools/ports.js';
import { PoolStore } from '../../src/pools/store.js';
import { PoolWorkflow } from '../../src/pools/workflow.js';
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

    await scratch.db
      .insertInto('fixture_parties')
      .values({ name: 'dvv', party_id: 'dvv', ledger_user_id: 'dvv', ledger_client_id: 'dvv' })
      .execute();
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
