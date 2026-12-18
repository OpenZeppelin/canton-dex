import { randomUUID } from 'node:crypto';
import {
  DEFERRAL_SECONDS,
  MAX_SETTLEMENT_DEFERRALS,
  type LiquidityRequestKind,
  type Profile,
} from '@canton-dex/shared';
import { sql } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { depositSettlementLedger } from '../../../src/deposits/settlement-ledger.js';
import { depositSettlementStore, saveDepositPreparation } from '../../../src/deposits/store.js';
import {
  MAX_SETTLEMENT_ATTEMPT_SIZE,
  requestTables,
  saveRecordedRequest,
} from '../../../src/liquidity-requests/store.js';
import { withSettlementTurn } from '../../../src/settlements/polling.js';
import { createSettlementEngine } from '../../../src/settlements/settlement-engine.js';
import { hasSettlementTurn } from '../../../src/settlements/store.js';
import { savePoolPause } from '../../../src/venue/store.js';
import { withdrawalSettlementLedger } from '../../../src/withdrawals/settlement-ledger.js';
import { saveWithdrawalPreparation, withdrawalSettlementStore } from '../../../src/withdrawals/store.js';
import { allocations, createStoredDepositPreparation } from '../../deposit-fixture.js';
import {
  committedAttempt,
  createCommittedSettlement,
  createLaterDeadline,
  getRequestIds,
  settledRequest,
  toRequestWithQuote,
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
    const noSwaps = () => Promise.resolve(false);
    const engine =
      kind === 'deposit'
        ? createSettlementEngine(
            app.db,
            withSettlementTurn(depositSettlementStore, kind, noSwaps),
            ledgers.deposit,
            onError,
          )
        : createSettlementEngine(
            app.db,
            withSettlementTurn(withdrawalSettlementStore, kind, noSwaps),
            ledgers.withdrawal,
            onError,
          );
    await engine.poll();
    await engine.drain();
    const attempt = ledger.submitSettlement.mock.lastCall?.[0];
    return attempt && getRequestIds(attempt);
  }

  async function seedRequestOfKind(
    kind: LiquidityRequestKind,
    isRecorded = true,
    settlementDeadline = createLaterDeadline(),
  ) {
    const id = randomUUID();
    if (kind === 'deposit')
      await saveDepositPreparation(
        app.db,
        traderAccountId,
        toRequestWithQuote(createStoredDepositPreparation(id, 'pool'), { settlementDeadline }),
      );
    else
      await saveWithdrawalPreparation(
        app.db,
        traderAccountId,
        toRequestWithQuote(createStoredWithdrawalPreparation(id, 'pool'), { settlementDeadline }),
      );
    if (isRecorded) await saveRecordedRequest(app.db, kind, id, recorded);
    return id;
  }

  /**
   * Makes the dry run of the kind expect the pool to skip each request whose ID is given. Returns the IDs of the requests
   * each call dry-runs.
   */
  function skipInDryRun(kind: LiquidityRequestKind, ...requestIds: string[]) {
    const dryRuns: string[][] = [];
    const skip = <R extends { preparation: { requestId: string } }>(requests: readonly R[]) => {
      dryRuns.push(requests.map(({ preparation }) => preparation.requestId));
      return requests
        .filter(({ preparation }) => requestIds.includes(preparation.requestId))
        .map((request) => ({ request, reason: 'BelowMinPayout' as const }));
    };
    if (kind === 'deposit') ledgers.deposit.loadSettlementDryRun.mockResolvedValue(skip);
    else ledgers.withdrawal.loadSettlementDryRun.mockResolvedValue(skip);
    return dryRuns;
  }

  const loadDeferral = (kind: LiquidityRequestKind, id: string) =>
    app.db
      .selectFrom(requestTables[kind])
      .select([
        'deferral_reason',
        'settlement_deferrals',
        sql<number>`round(extract(epoch from deferred_until - now()))::int`.as('delay'),
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();

  const markRetryDue = (kind: LiquidityRequestKind, id: string) =>
    app.db
      .updateTable(requestTables[kind])
      .set({ deferred_until: sql<string>`now()` })
      .where('id', '=', id)
      .execute();

  beforeEach(async ({ task }) => {
    await sql`TRUNCATE withdrawal_requests, deposit_requests, settlements, paused_pools CASCADE`.execute(app.db);
    traderAccountId = (await app.request(task.name, 'GET', '/v1/me')).json<Profile>().accountId;
    onError.mockClear();
    for (const ledger of Object.values(ledgers)) {
      const methods = [ledger.loadOperator, ledger.loadLedgerEnd, ledger.findSettlement, ledger.submitSettlement];
      for (const method of [...methods, ledger.loadSettlementDryRun]) method.mockReset();
      ledger.loadSettlementDryRun.mockResolvedValue(() => []);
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

  it('leaves a paused pool, its open attempt included, until the operator resumes it', async () => {
    const opened = await seedRequestOfKind('withdrawal');
    ledgers.withdrawal.findSettlement.mockResolvedValueOnce({ outcome: 'incomplete' });
    expect(await settleNext('withdrawal')).toBeUndefined();
    await savePoolPause(app.db, { poolId: 'pool', paused: true });
    const queued = await seedRequestOfKind('withdrawal');
    ledgers.withdrawal.findSettlement.mockClear();

    expect(await settleNext('withdrawal')).toBeUndefined();
    expect(ledgers.withdrawal.findSettlement).not.toHaveBeenCalled();
    await savePoolPause(app.db, { poolId: 'pool', paused: false });
    expect(await settleNext('withdrawal')).toEqual([opened]);
    expect(await settleNext('withdrawal')).toEqual([queued]);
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

  it('defers the requests the dry run expects the pool to skip, settles the others and retries them when due', async () => {
    const settled = await seedRequestOfKind('withdrawal');
    const deferred = await seedRequestOfKind('withdrawal');
    skipInDryRun('withdrawal', deferred);

    expect(await settleNext('withdrawal')).toEqual([settled]);
    expect(await loadDeferral('withdrawal', deferred)).toEqual({
      deferral_reason: 'BelowMinPayout',
      settlement_deferrals: 1,
      delay: DEFERRAL_SECONDS,
    });
    expect(await settleNext('withdrawal')).toBeUndefined();
    skipInDryRun('withdrawal');
    await markRetryDue('withdrawal', deferred);
    expect(await settleNext('withdrawal')).toEqual([deferred]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('fills the place of a deferred request from the queue and dry-runs only the new one', async () => {
    const ids = [];
    for (let index = 0; index <= MAX_SETTLEMENT_ATTEMPT_SIZE; index++) ids.push(await seedRequestOfKind('deposit'));
    const dryRuns = skipInDryRun('deposit', ...ids.slice(0, 1));

    expect(await settleNext('deposit')).toEqual(ids.slice(1));
    expect(ledgers.deposit.loadSettlementDryRun).toHaveBeenCalledOnce();
    expect(dryRuns).toEqual([ids.slice(0, MAX_SETTLEMENT_ATTEMPT_SIZE), ids.slice(MAX_SETTLEMENT_ATTEMPT_SIZE)]);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([
    ['comes due for a retry', true],
    ['is recorded', false],
  ])(
    'fills a deferred place only after the selected requests when an older one %s meanwhile',
    async (_label, isRecorded) => {
      const older = await seedRequestOfKind('deposit', isRecorded);
      if (isRecorded)
        await app.db
          .updateTable('deposit_requests')
          .set({ deferral_reason: 'BelowMinPayout', deferred_until: sql<string>`now() + interval '1 hour'` })
          .where('id', '=', older)
          .execute();
      const deferred = await seedRequestOfKind('deposit');
      const later = await seedRequestOfKind('deposit');
      skipInDryRun('deposit', deferred);
      const deferRequests = depositSettlementStore.deferRequests.bind(depositSettlementStore);
      const becomesDue = vi
        .spyOn(depositSettlementStore, 'deferRequests')
        .mockImplementationOnce(async (db, skipped) => {
          const result = await deferRequests(db, skipped);
          await (isRecorded ? markRetryDue('deposit', older) : saveRecordedRequest(app.db, 'deposit', older, recorded));
          return result;
        });

      // Appended after `later`, the older request would reload first and the committed attempt would no longer match.
      expect(await settleNext('deposit')).toEqual([later]);
      becomesDue.mockRestore();
      expect(await settleNext('deposit')).toEqual([older]);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it('opens no attempt when the dry run defers every request, and lets the other kind settle first', async () => {
    const deposit = await seedRequestOfKind('deposit');
    const withdrawal = await seedRequestOfKind('withdrawal');
    skipInDryRun('deposit', deposit);

    expect(await settleNext('deposit')).toBeUndefined();
    expect(await settleNext('withdrawal')).toEqual([withdrawal]);
    const attempts = await app.db.selectFrom('settlements').select('kind').execute();
    expect(attempts).toEqual([{ kind: 'withdrawal' }]);
    expect(onError).not.toHaveBeenCalled();
  });

  describe.each([
    [`deferred ${String(MAX_SETTLEMENT_DEFERRALS)} times`, 3_600_000, MAX_SETTLEMENT_DEFERRALS],
    ['whose retry would leave less than a deferral period before its deadline', 1_500 * DEFERRAL_SECONDS, 0],
  ])('a request %s', (_label, deadlineInMs, deferrals) => {
    let id: string;

    beforeEach(async () => {
      id = await seedRequestOfKind('deposit', true, new Date(Date.now() + deadlineInMs).toISOString());
      await app.db
        .updateTable('deposit_requests')
        .set({ settlement_deferrals: deferrals })
        .where('id', '=', id)
        .execute();
    });

    it('goes to the pool, which settles or skips it', async () => {
      skipInDryRun('deposit', id);

      expect(await settleNext('deposit')).toEqual([id]);
      expect(await loadDeferral('deposit', id)).toEqual({
        deferral_reason: null,
        settlement_deferrals: deferrals,
        delay: null,
      });
    });

    it('stays deferred while the pool would abort on an amount outside the Decimal range', async () => {
      ledgers.deposit.loadSettlementDryRun.mockResolvedValue((requests) =>
        requests.map((request) => ({ request, reason: 'OutOfRange' })),
      );

      expect(await settleNext('deposit')).toBeUndefined();
      expect(await loadDeferral('deposit', id)).toEqual({
        deferral_reason: 'OutOfRange',
        settlement_deferrals: deferrals,
        delay: DEFERRAL_SECONDS,
      });
      expect(onError).not.toHaveBeenCalled();
    });
  });
});
