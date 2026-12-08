import { randomUUID } from 'node:crypto';
import type { Profile } from '@canton-dex/shared';
import { status as grpcStatus } from '@grpc/grpc-js';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settlementLedger } from '../../../src/deposit-requests/settlement-ledger.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposit-requests/store.js';
import { saveRequestConfirmation } from '../../../src/liquidity-requests/store.js';
import type { SettlementResult } from '../../../src/platform/database.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposit-requests/settlement-ledger.js'));

const settled = { outcome: 'settled', receiptCid: 'receipt', stateCid: 'successor', updateId: 'settlement' } as const;
const archivedGrant = { outcome: 'grant-archived', contractId: 'archived-grant', ledgerOffset: 120 } as const;
const skipped = { outcome: 'skipped', reason: 'BelowMinLpOut', updateId: 'skip' } as const;

describe.skipIf(!hasDatabase)('deposit settlement engine', () => {
  const app = useOnboardingApp();
  const ledger = vi.mocked(settlementLedger);
  const committed = new Map<string, SettlementResult>();
  const onError = vi.fn();
  const createEngine = () => createSettlementEngine(app.db, depositSettlementStore, ledger, onError);
  let engine: ReturnType<typeof createEngine>;
  async function pollSettlements(current = engine) {
    await current.poll();
    await current.drain();
  }
  const loadAttempt = (id: string) =>
    app.db.selectFrom('deposit_settlements').selectAll().where('request_id', '=', id).executeTakeFirst();

  let traderAccountId: string;
  beforeEach(async ({ task }) => {
    await sql`TRUNCATE deposit_requests CASCADE`.execute(app.db);
    traderAccountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    for (const method of Object.values(ledger)) method.mockReset();
    engine = createEngine();
    onError.mockClear();
    committed.clear();
    ledger.loadOperator.mockResolvedValue('operator');
    ledger.loadLedgerEnd.mockResolvedValue(100);
    ledger.findSettlement.mockImplementation(({ commandId, beginOffset }) => {
      const result = committed.get(commandId);
      return Promise.resolve(
        result ? { outcome: 'found', end: beginOffset + 1, result } : { outcome: 'absent', end: beginOffset },
      );
    });
    ledger.submitSettlement.mockImplementation(({ commandId }) => {
      committed.set(commandId, settled);
      return Promise.resolve({ outcome: 'submitted' });
    });
  });

  async function seedConfirmedDeposit(poolId: string, grantContractId?: string) {
    const id = randomUUID();
    await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(id, poolId, grantContractId));
    await saveRequestConfirmation(app.db, 'deposit_requests', id, {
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
    expect(await app.db.selectFrom('deposit_settlements').select('request_id').execute()).toEqual([]);
    expect(ledger.submitSettlement).not.toHaveBeenCalled();
  });

  it.each([
    ['lost response', new Error('Settlement response lost'), settled],
    [
      'duplicate command',
      Object.assign(new Error('Duplicate command'), { grpcCodeValue: grpcStatus.ALREADY_EXISTS }),
      skipped,
    ],
  ] as const)('recovers the stored command after a %s and restart', async (_label, rejection, result) => {
    const id = await seedConfirmedDeposit('pool');
    ledger.submitSettlement.mockImplementationOnce(({ commandId }) => {
      committed.set(commandId, result);
      ledger.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
      return Promise.reject(rejection);
    });
    await pollSettlements();
    const attempt = await loadAttempt(id);
    expect(attempt?.result).toBeNull();
    expect(ledger.submitSettlement.mock.lastCall?.[0].commandId).toBe(attempt?.command_id);

    await app.restart();
    engine = createEngine();
    await pollSettlements();
    expect(ledger.submitSettlement).toHaveBeenCalledOnce();
    await pollSettlements();
    expect((await loadAttempt(id))?.result).toEqual(result);
    expect(ledger.findSettlement.mock.lastCall?.[0].commandId).toBe(attempt?.command_id);
    expect(ledger.submitSettlement).toHaveBeenCalledOnce();
  });

  it.each([
    ['stale pool state', grpcStatus.ABORTED],
    ['out-of-range deduplication offset', grpcStatus.OUT_OF_RANGE],
  ])('checkpoints before retrying the same command after a %s', async (_label, grpcCodeValue) => {
    const id = await seedConfirmedDeposit('pool');
    ledger.submitSettlement.mockRejectedValueOnce({ grpcCodeValue });
    await pollSettlements();
    const prior = await loadAttempt(id);
    ledger.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
    await pollSettlements();
    expect(ledger.submitSettlement).toHaveBeenCalledOnce();
    ledger.findSettlement.mockResolvedValueOnce({ outcome: 'absent', end: 130 });
    ledger.submitSettlement.mockImplementationOnce(async ({ commandId, beginOffset }) => {
      const saved = await loadAttempt(id);
      expect(saved).toMatchObject({ command_id: commandId, begin_offset: '130', result: null });
      expect(beginOffset).toBe(130);
      committed.set(commandId, settled);
      return { outcome: 'submitted' };
    });
    await pollSettlements();
    expect(ledger.submitSettlement.mock.calls.map(([attempt]) => attempt.commandId)).toEqual([
      prior?.command_id,
      prior?.command_id,
    ]);
    expect((await loadAttempt(id))?.result).toEqual(settled);
  });

  it.each([
    ['incomplete', { outcome: 'incomplete' }, { outcome: 'absent', end: 120 }, archivedGrant],
    ['behind the archive', { outcome: 'absent', end: 119 }, { outcome: 'found', end: 121, result: settled }, settled],
  ] as const)('keeps the deposit pending while history is %s', async (_label, inconclusive, finalScan, expected) => {
    const first = await seedConfirmedDeposit('pool', archivedGrant.contractId);
    const next = await seedConfirmedDeposit('pool');
    const rejection = { outcome: 'rejected', ledgerOffset: archivedGrant.ledgerOffset, result: archivedGrant } as const;
    ledger.submitSettlement.mockResolvedValueOnce(rejection).mockResolvedValueOnce(rejection);
    ledger.findSettlement
      .mockResolvedValueOnce({ outcome: 'absent', end: 100 })
      .mockResolvedValueOnce(inconclusive)
      .mockResolvedValueOnce({ outcome: 'absent', end: 119 })
      .mockResolvedValueOnce(finalScan);

    await pollSettlements();
    expect((await loadAttempt(first))?.result).toBeNull();
    expect(await loadAttempt(next)).toBeUndefined();
    await pollSettlements();
    expect((await loadAttempt(first))?.result).toEqual(expected);
    await pollSettlements();
    expect((await loadAttempt(next))?.result).toEqual(settled);
  });

  it('settles another pool during an in-flight deposit and advances the first pool after a skip', async () => {
    const first = await seedConfirmedDeposit('busy');
    const next = await seedConfirmedDeposit('busy');
    const release = Promise.withResolvers<undefined>();
    ledger.submitSettlement.mockImplementationOnce(async ({ commandId }) => {
      await release.promise;
      committed.set(commandId, skipped);
      return { outcome: 'submitted' };
    });
    let other: string;
    await engine.poll();
    try {
      await expect.poll(() => ledger.submitSettlement.mock.calls.length).toBe(1);
      other = await seedConfirmedDeposit('independent');
      await engine.poll();
      await expect.poll(async () => (await loadAttempt(other))?.result).toEqual(settled);
      await pollSettlements(createEngine());
      expect((await loadAttempt(first))?.result).toBeNull();
      expect(await loadAttempt(next)).toBeUndefined();
      expect(ledger.submitSettlement.mock.calls.map(([attempt]) => attempt.poolId)).toEqual(['busy', 'independent']);
    } finally {
      release.resolve(undefined);
      await engine.drain();
    }
    expect((await loadAttempt(first))?.result).toEqual(skipped);
    await pollSettlements();
    expect((await loadAttempt(next))?.result).toEqual(settled);
    expect(
      ledger.submitSettlement.mock.calls.map(([{ requests }]) =>
        requests.map(({ preparation }) => preparation.requestId),
      ),
    ).toEqual([[first], [other], [next]]);
    expect(onError).not.toHaveBeenCalled();
  });
});
