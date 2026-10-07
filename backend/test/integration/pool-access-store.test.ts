import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PoolAccessStore } from '../../src/governance/access-store.js';
import type { Account } from '../../src/iam/accounts.js';
import { Conflict } from '../../src/platform/errors.js';
import { scratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const DATABASE_URL = process.env.DEX_SETTLEMENT_TEST_DATABASE_URL;
const PACKAGE = 'package';
const POOL = 'pool';
const TRADER = 'trader::1220party';
const OPERATOR = 'operator::1220party';

describe.runIf(DATABASE_URL)('pool access store', () => {
  let scratch: ScratchDatabase;
  let store: PoolAccessStore;
  let account: Account;

  beforeEach(async () => {
    scratch = await scratchDatabase(DATABASE_URL ?? '');
    store = new PoolAccessStore(scratch.db, PACKAGE);
    account = { id: randomUUID(), issuer: 'test', subject: 'trader', displayName: 'Trader', role: 'TRADER' };
    await sql`INSERT INTO accounts(id,issuer,subject,display_name,role,party_id)
      VALUES(${account.id},${account.issuer},${account.subject},${account.displayName},${account.role},${TRADER})`.execute(
      scratch.db,
    );
    await sql`INSERT INTO pools(pool_id,config_id,state_id,package_id,name,active)
      VALUES(${POOL},'config','state',${PACKAGE},'Pool',true)`.execute(scratch.db);
  });

  afterEach(() => scratch.drop());

  it('deduplicates concurrent requests and preserves the pending request across reopen', async () => {
    const otherConnection = new PoolAccessStore(scratch.reopen(), PACKAGE);
    const requests = await Promise.all(
      Array.from({ length: 6 }, (_, index) => (index % 2 ? store : otherConnection).request(account, POOL, TRADER)),
    );
    expect(new Set(requests.map((request) => request.id)).size).toBe(1);
    const request = requests[0];
    expect(request).toMatchObject({ poolId: POOL, trader: TRADER, displayName: 'Trader', status: 'PENDING' });

    await scratch.initialize();
    const reopened = new PoolAccessStore(scratch.reopen(), PACKAGE);
    expect(await reopened.list(account.id)).toEqual([request]);
    expect(await reopened.list(randomUUID())).toEqual([]);
    expect(await reopened.request(account, POOL, TRADER)).toEqual(request);
    expect(await reopened.pending()).toEqual([]);
  });

  it('serializes competing approval and rejection decisions', async () => {
    const request = await store.request(account, POOL, TRADER);
    const otherConnection = new PoolAccessStore(scratch.reopen(), PACKAGE);
    const outcomes = await Promise.allSettled([
      store.decide(request.id, 'approve', OPERATOR, 42n),
      otherConnection.decide(request.id, 'reject', OPERATOR, 43n),
    ]);
    const successful = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const refused = outcomes.filter((outcome) => outcome.status === 'rejected');
    expect(successful).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBeInstanceOf(Conflict);
    expect(await store.get(request.id)).toEqual(successful[0]?.value);
  });

  it('lets a rejected trader request again without replacing the earlier decision', async () => {
    const first = await store.request(account, POOL, TRADER);
    const rejected = await store.decide(first.id, 'reject', OPERATOR, 42n);
    const second = await store.request(account, POOL, TRADER);

    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe('PENDING');
    expect(await store.get(first.id)).toEqual(rejected);
    expect(await store.decide(first.id, 'reject', 'another-operator', 99n)).toEqual(rejected);
    expect(await store.list(account.id)).toHaveLength(2);
  });

  it('preserves the original ledger identity and command IDs when approval repeats', async () => {
    const request = await store.request(account, POOL, TRADER);
    await store.decide(request.id, 'approve', OPERATOR, 42n);
    const pending = await store.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ id: request.id, status: 'APPROVING', operator: OPERATOR, beginOffset: 42n });
    expect(pending[0]?.attestationCommandId).not.toBe(pending[0]?.accessCommandId);

    const reopened = new PoolAccessStore(scratch.reopen(), PACKAGE);
    await reopened.decide(request.id, 'approve', 'another-operator', 99n);
    expect(await reopened.pending()).toEqual(pending);
    expect((await reopened.request(account, POOL, TRADER)).id).toBe(request.id);
    await reopened.finish(request.id, 'APPROVED');
    await expect(reopened.decide(request.id, 'approve', 'another-operator', 100n)).resolves.toMatchObject({
      id: request.id,
      status: 'APPROVED',
    });
    expect(await reopened.pending()).toEqual([]);
    await expect(reopened.decide(request.id, 'reject', OPERATOR, 101n)).rejects.toBeInstanceOf(Conflict);
  });

  it('preserves a failed approval and its error while allowing a new request', async () => {
    const first = await store.request(account, POOL, TRADER);
    await store.decide(first.id, 'approve', OPERATOR, 42n);
    const message = 'The reviewing operator changed. Request access again.';
    await store.finish(first.id, 'FAILED', message);

    const reopened = new PoolAccessStore(scratch.reopen(), PACKAGE);
    expect(await reopened.get(first.id)).toMatchObject({ id: first.id, status: 'FAILED', error: message });
    expect(await reopened.pending()).toEqual([]);
    await expect(reopened.decide(first.id, 'approve', OPERATOR, 43n)).rejects.toBeInstanceOf(Conflict);
    const second = await reopened.request(account, POOL, TRADER);
    expect(second.id).not.toBe(first.id);
    expect(second.status).toBe('PENDING');
    expect(second.error).toBeUndefined();
    expect(await reopened.list(account.id)).toEqual([
      second,
      expect.objectContaining({ id: first.id, status: 'FAILED', error: message }),
    ]);
  });

  it('only returns a trader after review, party confirmation and all onboarding steps complete', async () => {
    const onboardingId = randomUUID();
    expect(await store.trader(account.id)).toBeNull();
    await sql`INSERT INTO onboardings(id,account_id,application,review_decision,party_confirmed_at)
      VALUES(${onboardingId},${account.id},'{}','APPROVED',now())`.execute(scratch.db);
    expect(await store.trader(account.id)).toBeNull();
    await sql`INSERT INTO onboarding_steps(onboarding_id,step_key,command_id,status)
      VALUES(${onboardingId},'attestation',${randomUUID()},'PENDING'),
      (${onboardingId},${`access:${POOL}`},${randomUUID()},'PENDING')`.execute(scratch.db);
    expect(await store.trader(account.id)).toBeNull();
    await sql`UPDATE onboarding_steps SET status='CONFIRMED',contract_id='attestation-cid'
      WHERE onboarding_id=${onboardingId} AND step_key='attestation'`.execute(scratch.db);
    expect(await store.trader(account.id)).toBeNull();
    await sql`UPDATE onboarding_steps SET status='CONFIRMED',contract_id='access-cid'
      WHERE onboarding_id=${onboardingId} AND step_key=${`access:${POOL}`}`.execute(scratch.db);
    expect(await store.trader(account.id)).toBe(TRADER);

    await sql`UPDATE onboardings SET party_confirmed_at=NULL WHERE id=${onboardingId}`.execute(scratch.db);
    expect(await store.trader(account.id)).toBeNull();
    await sql`UPDATE onboardings SET party_confirmed_at=now(),review_decision='REJECTED'
      WHERE id=${onboardingId}`.execute(scratch.db);
    expect(await store.trader(account.id)).toBeNull();
  });
});
