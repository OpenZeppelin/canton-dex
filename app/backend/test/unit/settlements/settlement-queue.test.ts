import { randomUUID } from 'node:crypto';
import type { LiquidityRequestKind, Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { depositSettlementLedger } from '../../../src/deposits/settlement-ledger.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposits/store.js';
import { saveRequestConfirmation } from '../../../src/liquidity-requests/store.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { withdrawalSettlementLedger } from '../../../src/withdrawals/settlement-ledger.js';
import { saveWithdrawalPreparation, withdrawalSettlementStore } from '../../../src/withdrawals/store.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import { createStoredWithdrawalPreparation } from '../../withdrawal-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposits/settlement-ledger.js'));
vi.mock(import('../../../src/withdrawals/settlement-ledger.js'));

const settled = { outcome: 'settled', receiptCid: 'receipt', stateCid: 'successor', updateId: 'settlement' } as const;
const evidence = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'lock' };

describe.skipIf(!hasDatabase)('settlement of both request kinds', () => {
  const app = useOnboardingApp();
  const ledgers = { deposit: vi.mocked(depositSettlementLedger), withdrawal: vi.mocked(withdrawalSettlementLedger) };
  const onError = vi.fn();
  let traderAccountId: string;

  /** Polls the kind's engine once and returns the request it submitted, if any. */
  async function settleNext(kind: LiquidityRequestKind) {
    const ledger = ledgers[kind];
    ledger.submitSettlement.mockClear();
    const engine =
      kind === 'deposit'
        ? createSettlementEngine(app.db, depositSettlementStore, ledgers.deposit, onError)
        : createSettlementEngine(app.db, withdrawalSettlementStore, ledgers.withdrawal, onError);
    await engine.poll();
    await engine.drain();
    return ledger.submitSettlement.mock.lastCall?.[0].request.preparation.requestId;
  }

  async function seedRequestOfKind(kind: LiquidityRequestKind, confirmed = true) {
    const id = randomUUID();
    if (kind === 'deposit')
      await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(id, 'pool'));
    else await saveWithdrawalPreparation(app.db, traderAccountId, createStoredWithdrawalPreparation(id, 'pool'));
    if (confirmed) await saveRequestConfirmation(app.db, kind, id, evidence);
    return id;
  }

  beforeEach(async ({ task }) => {
    await sql`TRUNCATE withdrawal_requests, deposit_requests, settlements CASCADE`.execute(app.db);
    traderAccountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    onError.mockClear();
    for (const ledger of Object.values(ledgers)) {
      for (const method of [ledger.loadOperator, ledger.loadLedgerEnd, ledger.findSettlement, ledger.submitSettlement])
        method.mockReset();
      ledger.loadOperator.mockResolvedValue('operator');
      ledger.loadLedgerEnd.mockResolvedValue(100);
      ledger.findSettlement.mockImplementation(({ beginOffset }) =>
        Promise.resolve({ outcome: 'absent', end: beginOffset }),
      );
      ledger.submitSettlement.mockImplementation(({ beginOffset }) => {
        ledger.findSettlement.mockResolvedValueOnce({ outcome: 'found', end: beginOffset + 1, result: settled });
        return Promise.resolve({ outcome: 'submitted' });
      });
    }
  });

  it('settles the confirmed withdrawals of a pool one per attempt, oldest first', async () => {
    await seedRequestOfKind('withdrawal', false);
    const first = await seedRequestOfKind('withdrawal');
    const second = await seedRequestOfKind('withdrawal');

    expect([await settleNext('withdrawal'), await settleNext('withdrawal'), await settleNext('withdrawal')]).toEqual([
      first,
      second,
      undefined,
    ]);
    const attempts = await app.db.selectFrom('settlements').select(['kind', 'result']).execute();
    expect(attempts).toEqual([
      { kind: 'withdrawal', result: settled },
      { kind: 'withdrawal', result: settled },
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['withdrawal', 'deposit'],
    ['deposit', 'withdrawal'],
  ] as const)('holds a %s back while a %s of its pool settles', async (kind, other) => {
    const id = await seedRequestOfKind(kind);
    const open = { kind: other, pool_id: 'pool', operator_party: 'operator', begin_offset: '100' };
    const commandId = randomUUID();
    await app.db
      .insertInto('settlements')
      .values({ ...open, command_id: commandId })
      .execute();

    expect(await settleNext(kind)).toBeUndefined();
    await app.db
      .updateTable('settlements')
      .set({ result: JSON.stringify(settled) })
      .where('command_id', '=', commandId)
      .execute();
    expect(await settleNext(kind)).toBe(id);
    expect(onError).not.toHaveBeenCalled();
  });

  it('settles the confirmed requests of a pool in arrival order across kinds', async () => {
    const withdrawal = await seedRequestOfKind('withdrawal');
    const deposit = await seedRequestOfKind('deposit');

    expect(await settleNext('deposit')).toBeUndefined();
    expect(await settleNext('withdrawal')).toBe(withdrawal);
    expect(await settleNext('deposit')).toBe(deposit);
    expect(onError).not.toHaveBeenCalled();
  });

  it('resumes an open attempt after an older request of the other kind is confirmed', async () => {
    const withdrawal = await seedRequestOfKind('withdrawal', false);
    const deposit = await seedRequestOfKind('deposit');
    ledgers.deposit.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
    expect(await settleNext('deposit')).toBeUndefined();

    await saveRequestConfirmation(app.db, 'withdrawal', withdrawal, evidence);
    expect(await settleNext('withdrawal')).toBeUndefined();
    expect(await settleNext('deposit')).toBe(deposit);
    expect(await settleNext('withdrawal')).toBe(withdrawal);
    expect(onError).not.toHaveBeenCalled();
  });
});
