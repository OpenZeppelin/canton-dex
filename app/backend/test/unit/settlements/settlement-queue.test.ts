import { randomUUID } from 'node:crypto';
import type { LiquidityRequestKind, Profile } from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { depositSettlementLedger } from '../../../src/deposits/settlement-ledger.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposits/store.js';
import { saveRecordedRequest } from '../../../src/liquidity-requests/store.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { hasSettlementTurn } from '../../../src/settlements/store.js';
import { withdrawalSettlementLedger } from '../../../src/withdrawals/settlement-ledger.js';
import { saveWithdrawalPreparation, withdrawalSettlementStore } from '../../../src/withdrawals/store.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import {
  committedAttempt,
  createCommittedSettlement,
  getRequestIds,
  settledRequest,
} from '../../settlement-fixture.js';
import { createStoredWithdrawalPreparation } from '../../withdrawal-fixture.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

vi.mock(import('../../../src/deposits/settlement-ledger.js'));
vi.mock(import('../../../src/withdrawals/settlement-ledger.js'));

const recorded = { ...allocations, ledgerOffset: 60, nodeId: 1, updateId: 'lock' };

describe.skipIf(!hasDatabase)('settlement of both request kinds', () => {
  const app = useOnboardingApp();
  const ledgers = { deposit: vi.mocked(depositSettlementLedger), withdrawal: vi.mocked(withdrawalSettlementLedger) };
  const onError = vi.fn();
  let traderAccountId: string;

  /** Polls the kind's engine once and returns the IDs of the requests it submitted, if any. */
  async function settleNext(kind: LiquidityRequestKind) {
    const ledger = ledgers[kind];
    ledger.submitSettlement.mockClear();
    const engine =
      kind === 'deposit'
        ? createSettlementEngine(app.db, depositSettlementStore, ledgers.deposit, onError)
        : createSettlementEngine(app.db, withdrawalSettlementStore, ledgers.withdrawal, onError);
    await engine.poll();
    await engine.drain();
    const attempt = ledger.submitSettlement.mock.lastCall?.[0];
    return attempt && getRequestIds(attempt);
  }

  async function seedRequestOfKind(kind: LiquidityRequestKind, isRecorded = true) {
    const id = randomUUID();
    if (kind === 'deposit')
      await saveDepositPreparation(app.db, traderAccountId, createStoredDepositPreparation(id, 'pool'));
    else await saveWithdrawalPreparation(app.db, traderAccountId, createStoredWithdrawalPreparation(id, 'pool'));
    if (isRecorded) await saveRecordedRequest(app.db, kind, id, recorded);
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
      ledger.submitSettlement.mockImplementation((attempt) => {
        const result = createCommittedSettlement(attempt);
        ledger.findSettlement.mockResolvedValueOnce({ outcome: 'found', end: attempt.beginOffset + 1, result });
        return Promise.resolve({ outcome: 'submitted' });
      });
    }
  });

  it('settles the recorded withdrawals of a pool in one attempt, oldest first', async () => {
    await seedRequestOfKind('withdrawal', false);
    const first = await seedRequestOfKind('withdrawal');
    const second = await seedRequestOfKind('withdrawal');

    expect([await settleNext('withdrawal'), await settleNext('withdrawal')]).toEqual([[first, second], undefined]);
    const attempts = await app.db.selectFrom('settlements').select(['kind', 'result']).execute();
    expect(attempts).toEqual([{ kind: 'withdrawal', result: committedAttempt }]);
    const results = await app.db
      .selectFrom('withdrawal_requests')
      .select('settlement_result')
      .where('id', 'in', [first, second])
      .execute();
    expect(results).toEqual([{ settlement_result: settledRequest }, { settlement_result: settledRequest }]);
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
      .set({ result: JSON.stringify(committedAttempt) })
      .where('command_id', '=', commandId)
      .execute();
    expect(await settleNext(kind)).toEqual([id]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('ends an attempt before an older request of the other kind, in arrival order across kinds', async () => {
    const first = await seedRequestOfKind('deposit');
    const withdrawal = await seedRequestOfKind('withdrawal');
    const last = await seedRequestOfKind('deposit');

    expect(await settleNext('withdrawal')).toBeUndefined();
    expect(await settleNext('deposit')).toEqual([first]);
    expect(await settleNext('deposit')).toBeUndefined();
    expect(await settleNext('withdrawal')).toEqual([withdrawal]);
    expect(await settleNext('deposit')).toEqual([last]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps arrival order across kinds for the requests a rejected attempt returns to the queue', async () => {
    const first = await seedRequestOfKind('deposit');
    const rejected = await seedRequestOfKind('deposit');
    const withdrawal = await seedRequestOfKind('withdrawal');
    const last = await seedRequestOfKind('deposit');
    const grant = { outcome: 'grant-archived', contractId: 'grant', ledgerOffset: 100 } as const;
    const rejection = { outcome: 'rejected', ledgerOffset: 100 } as const;
    const result = { ...rejection, requestResults: { [rejected]: grant } };
    ledgers.deposit.submitSettlement.mockResolvedValueOnce({ ...rejection, result });

    expect(await settleNext('deposit')).toEqual([first, rejected]);
    expect([await settleNext('withdrawal'), await settleNext('deposit')]).toEqual([undefined, [first]]);
    expect([await settleNext('deposit'), await settleNext('withdrawal')]).toEqual([undefined, [withdrawal]]);
    expect(await settleNext('deposit')).toEqual([last]);
    const saved = await app.db
      .selectFrom('deposit_requests')
      .select('settlement_result')
      .where('id', '=', rejected)
      .executeTakeFirst();
    expect(saved).toEqual({ settlement_result: grant });
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['deposit', 'swap'],
    ['swap', 'withdrawal'],
  ] as const)('gives %s and %s separate turns while both queues can settle', async (last, other) => {
    await app.db
      .insertInto('settlements')
      .values({
        kind: last,
        pool_id: 'pool',
        command_id: randomUUID(),
        operator_party: 'operator',
        begin_offset: '100',
        result: JSON.stringify(committedAttempt),
        swap_input_allocation: last === 'swap' ? 'swap-input' : null,
      })
      .execute();
    const ready = () => Promise.resolve(true);
    expect(await hasSettlementTurn(app.db, 'pool', last, ready)).toBe(false);
    expect(await hasSettlementTurn(app.db, 'pool', other, ready)).toBe(true);
    expect(await hasSettlementTurn(app.db, 'pool', last, () => Promise.resolve(false))).toBe(true);
  });

  it('resumes an open attempt after an older request of the other kind is recorded', async () => {
    const withdrawal = await seedRequestOfKind('withdrawal', false);
    const deposit = await seedRequestOfKind('deposit');
    ledgers.deposit.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
    expect(await settleNext('deposit')).toBeUndefined();

    await saveRecordedRequest(app.db, 'withdrawal', withdrawal, recorded);
    expect(await settleNext('withdrawal')).toBeUndefined();
    expect(await settleNext('deposit')).toEqual([deposit]);
    expect(await settleNext('withdrawal')).toEqual([withdrawal]);
    expect(onError).not.toHaveBeenCalled();
  });
});
