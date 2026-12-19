import { randomUUID } from 'node:crypto';
import type { Profile } from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { sql } from 'kysely';
import { assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { depositSettlementLedger } from '../../../src/deposits/settlement-ledger.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposits/store.js';
import { MAX_SETTLEMENT_ATTEMPT_SIZE, saveRecordedRequest } from '../../../src/liquidity-requests/store.js';
import type { ClosedSettlementAttempt } from '../../../src/platform/database.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import {
  committedAttempt,
  createCommittedSettlement,
  getRequestIds,
  settledRequest,
  skippedRequest,
} from '../../settlement-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposits/settlement-ledger.js'));

const archivedGrant = { outcome: 'grant-archived', contractId: 'archived-grant', ledgerOffset: 120 } as const;
const inactiveGrant = { outcome: 'grant-inactive', contractId: 'inactive-grant', ledgerOffset: 120 } as const;

describe.skipIf(!hasDatabase)('deposit settlement engine', () => {
  const app = useOnboardingApp();
  const ledger = vi.mocked(depositSettlementLedger);
  const committed = new Map<string, ClosedSettlementAttempt>();
  const onError = vi.fn();
  const createEngine = () => createSettlementEngine(app.db, depositSettlementStore, ledger, onError);
  let engine: ReturnType<typeof createEngine>;
  async function pollSettlements(current = engine) {
    await current.poll();
    await current.drain();
  }
  /** The attempt a deposit is linked to, with the deposit's own result. */
  const loadAttempt = (id: string) =>
    app.db
      .selectFrom('deposit_requests')
      .innerJoin('settlements', 'settlements.command_id', 'deposit_requests.settlement_id')
      .selectAll('settlements')
      .select('deposit_requests.settlement_result as requestResult')
      .where('deposit_requests.id', '=', id)
      .executeTakeFirst();

  let traderAccountId: string;
  beforeEach(async ({ task }) => {
    await sql`TRUNCATE deposit_requests, settlements CASCADE`.execute(app.db);
    traderAccountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    for (const method of Object.values(ledger)) method.mockReset();
    engine = createEngine();
    onError.mockClear();
    committed.clear();
    ledger.loadOperator.mockResolvedValue('operator');
    ledger.loadLedgerEnd.mockResolvedValue(100);
    ledger.loadSettlementDryRun.mockResolvedValue(() => []);
    ledger.findSettlement.mockImplementation(({ commandId, beginOffset }) => {
      const result = committed.get(commandId);
      return Promise.resolve(
        result ? { outcome: 'found', end: beginOffset + 1, result } : { outcome: 'absent', end: beginOffset },
      );
    });
    ledger.submitSettlement.mockImplementation((attempt) => {
      committed.set(attempt.commandId, createCommittedSettlement(attempt));
      return Promise.resolve({ outcome: 'submitted' });
    });
  });

  async function seedRecordedDeposit(poolId: string, grantContractId?: string) {
    const id = randomUUID();
    await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(id, poolId, grantContractId));
    await saveRecordedRequest(app.db, 'deposit', id, {
      ...allocations,
      ledgerOffset: 60,
      nodeId: 1,
      updateId: 'lock',
    });
    return id;
  }

  it('ignores pending requests', async () => {
    await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(randomUUID(), 'pool'));
    await pollSettlements();
    expect(await app.db.selectFrom('settlements').select('command_id').execute()).toEqual([]);
    expect(ledger.submitSettlement).not.toHaveBeenCalled();
  });

  it('settles at most 20 deposits of a pool per attempt, in arrival order', async () => {
    const ids: string[] = [];
    for (let index = 0; index < MAX_SETTLEMENT_ATTEMPT_SIZE + 5; index++) ids.push(await seedRecordedDeposit('pool'));

    await pollSettlements();
    await pollSettlements();

    expect(ledger.submitSettlement.mock.calls.map(([attempt]) => getRequestIds(attempt))).toEqual([
      ids.slice(0, MAX_SETTLEMENT_ATTEMPT_SIZE),
      ids.slice(MAX_SETTLEMENT_ATTEMPT_SIZE),
    ]);
    const results = await app.db.selectFrom('deposit_requests').select('settlement_result').execute();
    expect(results.map(({ settlement_result }) => settlement_result)).toEqual(ids.map(() => settledRequest));
    expect(onError).not.toHaveBeenCalled();
  });

  it('rolls back an attempt that would take a deposit another attempt settled', async () => {
    const id = await seedRecordedDeposit('pool');
    await pollSettlements();
    const attempt = ledger.submitSettlement.mock.lastCall?.[0];
    assert.isDefined(attempt);

    await expect(
      depositSettlementStore.insertSettlement(app.db, { ...attempt, commandId: randomUUID() }),
    ).rejects.toThrow();

    expect(await loadAttempt(id)).toMatchObject({
      command_id: attempt.commandId,
      result: committedAttempt,
      requestResult: settledRequest,
    });
    expect(await app.db.selectFrom('settlements').select(['command_id', 'kind']).execute()).toEqual([
      { command_id: attempt.commandId, kind: 'deposit' },
    ]);
  });

  it('keeps a recorded request waiting while its pool has another open settlement', async () => {
    const id = await seedRecordedDeposit('pool');
    const open = {
      command_id: randomUUID(),
      kind: 'deposit',
      pool_id: 'pool',
      operator_party: 'operator',
      begin_offset: '100',
    } as const;
    await app.db.insertInto('settlements').values(open).execute();
    await expect(
      app.db
        .insertInto('settlements')
        .values({ ...open, command_id: randomUUID() })
        .execute(),
    ).rejects.toMatchObject({ code: '23505' });
    await pollSettlements();
    expect(await loadAttempt(id)).toBeUndefined();
    expect(ledger.submitSettlement).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('requires a linked settlement to exist', async () => {
    const id = await seedRecordedDeposit('pool');
    await expect(
      app.db.updateTable('deposit_requests').set({ settlement_id: randomUUID() }).where('id', '=', id).execute(),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it.each([
    ['lost response', new Error('Settlement response lost'), settledRequest],
    [
      'duplicate command',
      Object.assign(new Error('Duplicate command'), { grpcCodeValue: grpcStatus.ALREADY_EXISTS }),
      skippedRequest,
    ],
  ] as const)(
    'recovers the stored command and its deposits after a %s and restart',
    async (_label, rejection, result) => {
      const first = await seedRecordedDeposit('pool');
      const second = await seedRecordedDeposit('pool');
      ledger.submitSettlement.mockImplementationOnce((attempt) => {
        committed.set(attempt.commandId, createCommittedSettlement(attempt, { [first]: result }));
        ledger.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
        return Promise.reject(rejection);
      });
      await pollSettlements();
      const attempt = await loadAttempt(first);
      expect(attempt?.result).toBeNull();
      expect(ledger.submitSettlement.mock.lastCall?.[0].commandId).toBe(attempt?.command_id);

      await app.restart();
      engine = createEngine();
      await pollSettlements();
      expect(ledger.submitSettlement).toHaveBeenCalledOnce();
      await pollSettlements();
      expect(await loadAttempt(first)).toMatchObject({ result: committedAttempt, requestResult: result });
      expect(await loadAttempt(second)).toMatchObject({
        command_id: attempt?.command_id,
        requestResult: settledRequest,
      });
      const resumed = ledger.findSettlement.mock.lastCall?.[0];
      expect(resumed && [resumed.commandId, getRequestIds(resumed)]).toEqual([attempt?.command_id, [first, second]]);
      expect(ledger.submitSettlement).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['stale pool state', grpcStatus.ABORTED],
    ['out-of-range deduplication offset', grpcStatus.OUT_OF_RANGE],
  ])('checkpoints before retrying the same command after a %s', async (_label, grpcCodeValue) => {
    const id = await seedRecordedDeposit('pool');
    ledger.submitSettlement.mockRejectedValueOnce({ grpcCodeValue });
    await pollSettlements();
    const prior = await loadAttempt(id);
    // The pool waits out the retry delay of its failed pass.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    ledger.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
    await pollSettlements();
    expect(ledger.submitSettlement).toHaveBeenCalledOnce();
    ledger.findSettlement.mockResolvedValueOnce({ outcome: 'absent', end: 130 });
    ledger.submitSettlement.mockImplementationOnce(async (attempt) => {
      const saved = await loadAttempt(id);
      expect(saved).toMatchObject({ command_id: attempt.commandId, begin_offset: '130', result: null });
      expect(attempt.beginOffset).toBe(130);
      committed.set(attempt.commandId, createCommittedSettlement(attempt));
      return { outcome: 'submitted' };
    });
    await pollSettlements();
    expect(ledger.submitSettlement.mock.calls.map(([attempt]) => attempt.commandId)).toEqual([
      prior?.command_id,
      prior?.command_id,
    ]);
    expect((await loadAttempt(id))?.requestResult).toEqual(settledRequest);
  });

  it.each([
    ['incomplete', archivedGrant, { outcome: 'incomplete' }, { outcome: 'absent', end: 120 }, archivedGrant],
    ['behind the archive', archivedGrant, { outcome: 'absent', end: 119 }, 'committed', settledRequest],
    [
      'behind the snapshot',
      inactiveGrant,
      { outcome: 'absent', end: 119 },
      { outcome: 'absent', end: 120 },
      inactiveGrant,
    ],
  ] as const)(
    'waits while history is %s, then settles the attempt’s other deposit',
    async (_label, grant, inconclusive, finalScan, expected) => {
      const first = await seedRecordedDeposit('pool', grant.contractId);
      const next = await seedRecordedDeposit('pool');
      const requestResults = { [first]: grant };
      const rejection = { outcome: 'rejected', ledgerOffset: grant.ledgerOffset } as const;
      const submission = { ...rejection, result: { ...rejection, requestResults } };
      ledger.submitSettlement.mockResolvedValueOnce(submission).mockResolvedValueOnce(submission);
      ledger.findSettlement
        .mockResolvedValueOnce({ outcome: 'absent', end: 100 })
        .mockResolvedValueOnce(inconclusive)
        .mockResolvedValueOnce({ outcome: 'absent', end: 119 })
        .mockImplementationOnce((attempt) =>
          Promise.resolve(
            finalScan === 'committed'
              ? { outcome: 'found', end: 121, result: createCommittedSettlement(attempt) }
              : finalScan,
          ),
        );

      await pollSettlements();
      const attempt = await loadAttempt(first);
      expect(attempt?.result).toBeNull();
      expect((await loadAttempt(next))?.command_id).toBe(attempt?.command_id);
      await pollSettlements();
      expect((await loadAttempt(first))?.requestResult).toEqual(expected);
      await pollSettlements();
      expect((await loadAttempt(next))?.requestResult).toEqual(settledRequest);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('returns the other deposits of a rejected attempt to the queue', async () => {
    const first = await seedRecordedDeposit('pool');
    const rejected = await seedRecordedDeposit('pool', archivedGrant.contractId);
    const last = await seedRecordedDeposit('pool');
    const rejection = { outcome: 'rejected', ledgerOffset: archivedGrant.ledgerOffset } as const;
    const result = { ...rejection, requestResults: { [rejected]: archivedGrant } };
    ledger.submitSettlement.mockResolvedValueOnce({ ...rejection, result });
    ledger.findSettlement.mockResolvedValueOnce({ outcome: 'absent', end: 100 }).mockResolvedValueOnce({
      outcome: 'absent',
      end: 120,
    });

    await pollSettlements();
    expect(await loadAttempt(rejected)).toMatchObject({ result: rejection, requestResult: archivedGrant });
    expect([await loadAttempt(first), await loadAttempt(last)]).toEqual([undefined, undefined]);
    await pollSettlements();
    expect(ledger.submitSettlement.mock.calls.map(([attempt]) => getRequestIds(attempt))).toEqual([
      [first, rejected, last],
      [first, last],
    ]);
    expect((await loadAttempt(last))?.requestResult).toEqual(settledRequest);
  });

  it('settles another pool during an in-flight attempt and records each deposit’s own outcome', async () => {
    const first = await seedRecordedDeposit('busy');
    const next = await seedRecordedDeposit('busy');
    const release = Promise.withResolvers<undefined>();
    ledger.submitSettlement.mockImplementationOnce(async (attempt) => {
      await release.promise;
      committed.set(attempt.commandId, createCommittedSettlement(attempt, { [first]: skippedRequest }));
      return { outcome: 'submitted' };
    });
    let other: string;
    await engine.poll();
    try {
      await expect.poll(() => ledger.submitSettlement.mock.calls.length).toBe(1);
      other = await seedRecordedDeposit('independent');
      await engine.poll();
      await expect.poll(async () => (await loadAttempt(other))?.requestResult).toEqual(settledRequest);
      await pollSettlements(createEngine());
      expect((await loadAttempt(first))?.result).toBeNull();
      expect(ledger.submitSettlement.mock.calls.map(([attempt]) => attempt.poolId)).toEqual(['busy', 'independent']);
    } finally {
      release.resolve(undefined);
      await engine.drain();
    }
    expect([(await loadAttempt(first))?.requestResult, (await loadAttempt(next))?.requestResult]).toEqual([
      skippedRequest,
      settledRequest,
    ]);
    expect(ledger.submitSettlement.mock.calls.map(([attempt]) => getRequestIds(attempt))).toEqual([
      [first, next],
      [other],
    ]);
    expect(onError).not.toHaveBeenCalled();
  });
});
