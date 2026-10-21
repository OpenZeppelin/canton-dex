import { WalletWorkflow } from '../../../src/operations/wallet-workflow.js';
import { WalletJournalFixture as Progress, WalletLedgerFixture as Ledger } from '../operations/wallet-fixture.js';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import type { Kind, Preparation, Result } from '../../../src/liquidity/model.js';
import { LiquidityWorkflow } from '../../../src/liquidity/workflow.js';
import { AccessDenied, Conflict, InvalidRequest, NotFound } from '../../../src/platform/errors.js';
import { jsonText } from '../../../src/platform/json.js';
import { problemFor } from '../../../src/platform/problems.js';
import { epochNanos, instantText } from '../../../src/platform/time.js';
import type { Submission } from '../../../src/swaps/model.js';

const NOW = epochNanos('2026-09-22T12:00:00Z');
const TRADER: Account = {
  id: randomUUID(),
  issuer: 'issuer',
  subject: 'trader',
  displayName: 'Trader',
  role: 'TRADER',
};
const QUOTE = { admin: 'issuer', id: 'QUOTE' };
const LP = { admin: 'dvv', id: 'LP' };
const SIGNATURE = Buffer.alloc(64).toString('base64');
const SILENT_LOG = { warn: () => undefined };
const KINDS: readonly Kind[] = ['DEPOSIT', 'WITHDRAW'];

class TestClock {
  now = NOW;
  readonly read = () => this.now;
}

async function code(run: Promise<unknown>): Promise<string | undefined> {
  const error = await run.then(
    () => undefined,
    (failure: unknown) => failure,
  );
  return error instanceof Conflict ? error.code : undefined;
}

describe('liquidity workflow', () => {
  let clock: TestClock;
  let store: Progress<'liquidity'>;
  let ledger: Ledger;
  let workflow: LiquidityWorkflow;

  beforeEach(() => {
    clock = new TestClock();
    store = new Progress('liquidity', clock.read);
    ledger = new Ledger('liquidity', clock.read);
    workflow = new LiquidityWorkflow(new WalletWorkflow(store, ledger, store, SILENT_LOG, clock.read));
  });

  async function prepare(kind: Kind): Promise<Preparation> {
    if (kind === 'DEPOSIT') {
      const q = await workflow.quoteDeposit(TRADER, 'token', {
        poolId: 'pool',
        maxBaseAmount: '10',
        maxQuoteAmount: '25',
        slippageBps: 100,
      });
      return workflow.prepareDeposit(TRADER, 'token', {
        quoteId: q.quoteId,
        minLpOut: q.minLpOut,
        minRatio: q.minRatio,
        maxRatio: q.maxRatio,
        settlementDeadline: epochNanos(q.settlementDeadline),
      });
    }
    const q = await workflow.quoteWithdrawal(TRADER, 'token', { poolId: 'pool', lpAmount: '1', slippageBps: 100 });
    return workflow.prepareWithdrawal(TRADER, 'token', {
      quoteId: q.quoteId,
      minBaseOut: q.minBaseOut,
      minQuoteOut: q.minQuoteOut,
      settlementDeadline: epochNanos(q.settlementDeadline),
    });
  }

  function signed(prepared: Preparation): Submission {
    return { preparationId: prepared.preparationId, signature: SIGNATURE };
  }

  it('identifies the invalid liquidity amount before requesting a ledger quote', async () => {
    for (const field of ['maxBaseAmount', 'maxQuoteAmount'] as const) {
      await expect(
        workflow.quoteDeposit(TRADER, 'token', {
          poolId: 'pool',
          maxBaseAmount: '1',
          maxQuoteAmount: '1',
          slippageBps: 100,
          [field]: '0',
        }),
      ).rejects.toMatchObject({ field });
    }
    await expect(
      workflow.quoteWithdrawal(TRADER, 'token', { poolId: 'pool', lpAmount: '0', slippageBps: 100 }),
    ).rejects.toMatchObject({ field: 'lpAmount' });
    expect(ledger.quotes).toBe(0);
  });

  it('explains deposit and withdrawal minima above the quote before preparing a transaction', async () => {
    const deposit = await workflow.quoteDeposit(TRADER, 'token', {
      poolId: 'pool',
      maxBaseAmount: '10',
      maxQuoteAmount: '25',
      slippageBps: 100,
    });
    const withdrawal = await workflow.quoteWithdrawal(TRADER, 'token', {
      poolId: 'pool',
      lpAmount: '1',
      slippageBps: 100,
    });
    for (const result of [
      workflow.prepareDeposit(TRADER, 'token', {
        quoteId: deposit.quoteId,
        minLpOut: '11',
        minRatio: deposit.minRatio,
        maxRatio: deposit.maxRatio,
        settlementDeadline: epochNanos(deposit.settlementDeadline),
      }),
      workflow.prepareWithdrawal(TRADER, 'token', {
        quoteId: withdrawal.quoteId,
        minBaseOut: '2',
        minQuoteOut: withdrawal.minQuoteOut,
        settlementDeadline: epochNanos(withdrawal.settlementDeadline),
      }),
    ]) {
      const failure: unknown = await result.catch((error: unknown) => error);
      expect(problemFor(failure)).toEqual({
        status: 400,
        code: 'MINIMUM_OUTPUT_EXCEEDS_QUOTE',
        detail: 'Minimum output exceeds quoted output',
      });
    }
    expect(ledger.preparations).toBe(0);
    expect(store.preparations.size).toBe(0);
  });

  it('a deposit and a withdrawal keep the signed terms and dispatch each preparation once', async () => {
    for (const kind of KINDS) {
      const prepared = await prepare(kind);
      expect(prepared.action).toBe('SUBMIT');
      expect(prepared.recoveryEffects).toEqual([]);
      expect((await workflow.submit(kind, TRADER, 'token', signed(prepared))).status).toBe('READY');
      await workflow.submit(kind, TRADER, 'token', signed(prepared));
      expect(store.get(prepared.requestId).terms).toEqual(prepared.terms);
    }
    expect(ledger.submissions).toBe(2);
    expect(ledger.verifications).toBe(2);
  });

  it('ownership, kind and signature are checked before dispatch', async () => {
    const prepared = await prepare('DEPOSIT');
    const stranger: Account = {
      id: randomUUID(),
      issuer: 'issuer',
      subject: 'other',
      displayName: 'Other',
      role: 'TRADER',
    };
    await expect(workflow.get(prepared.requestId, 'DEPOSIT', stranger)).rejects.toThrow(NotFound);
    await expect(workflow.submit('WITHDRAW', TRADER, 'token', signed(prepared))).rejects.toThrow(NotFound);
    ledger.badSignature = true;
    await expect(workflow.submit('DEPOSIT', TRADER, 'token', signed(prepared))).rejects.toThrow(InvalidRequest);
    expect(ledger.submissions).toBe(0);
    expect(store.get(prepared.requestId).status).toBe('PREPARED');
    const operator: Account = {
      id: randomUUID(),
      issuer: 'issuer',
      subject: 'operator',
      displayName: 'Operator',
      role: 'OPERATOR',
    };
    await expect(workflow.positions(operator, 'token')).rejects.toThrow(AccessDenied);
  });

  it('a prepared quote cannot change the signed limits or reuse an expired preparation', async () => {
    const quote = await workflow.quoteDeposit(TRADER, 'token', {
      poolId: 'pool',
      maxBaseAmount: '10',
      maxQuoteAmount: '25',
      slippageBps: 100,
    });
    const input = {
      quoteId: quote.quoteId,
      minLpOut: quote.minLpOut,
      minRatio: quote.minRatio,
      maxRatio: quote.maxRatio,
      settlementDeadline: epochNanos(quote.settlementDeadline),
    };
    const prepared = await workflow.prepareDeposit(TRADER, 'token', input);
    expect(await workflow.prepareDeposit(TRADER, 'token', input)).toEqual(prepared);
    expect(await code(workflow.prepareDeposit(TRADER, 'token', { ...input, minLpOut: '8' }))).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
    clock.now = epochNanos(prepared.expiresAt);
    expect(await code(workflow.prepareDeposit(TRADER, 'token', input))).toBe('PREPARATION_EXPIRED');
    expect(ledger.preparations).toBe(1);
  });

  it('pause and revocation block new operations without hiding progress or recovery', async () => {
    for (const kind of KINDS) {
      const prepared = await prepare(kind);
      const unsigned = await store.pendingOwned(
        kind === 'DEPOSIT' ? 'deposit' : 'withdraw',
        prepared.preparationId,
        TRADER,
      );
      const request = store.get(prepared.requestId);
      const terms = prepared.terms;
      const again = () =>
        'mode' in terms
          ? workflow.prepareDeposit(TRADER, 'token', {
              quoteId: request.quoteId,
              minLpOut: terms.minLpOut,
              minRatio: terms.minRatio,
              maxRatio: terms.maxRatio,
              settlementDeadline: epochNanos(terms.settlementDeadline),
            })
          : workflow.prepareWithdrawal(TRADER, 'token', {
              quoteId: request.quoteId,
              minBaseOut: terms.minBaseOut,
              minQuoteOut: terms.minQuoteOut,
              settlementDeadline: epochNanos(terms.settlementDeadline),
            });
      store.paused = true;
      expect(await code(prepare(kind))).toBe('POOL_PAUSED');
      expect(await code(again())).toBe('POOL_PAUSED');
      expect(await code(workflow.submit(kind, TRADER, 'token', signed(prepared)))).toBe('POOL_PAUSED');
      store.paused = false;
      ledger.accessRevoked = true;
      expect(await code(again())).toBe('POOL_ACCESS_REQUIRED');
      expect(await code(workflow.submit(kind, TRADER, 'token', signed(prepared)))).toBe('POOL_ACCESS_REQUIRED');
      expect(
        (await store.pendingOwned(kind === 'DEPOSIT' ? 'deposit' : 'withdraw', prepared.preparationId, TRADER))
          .signature,
      ).toBeNull();
      expect((await workflow.get(prepared.requestId, kind, TRADER)).status).toBe('PREPARED');
      ledger.accessRevoked = false;
      await workflow.submit(kind, TRADER, 'token', signed(prepared));
      clock.now = epochNanos(terms.settlementDeadline);
      const recovery = await workflow.prepareRecovery(prepared.requestId, kind, TRADER, 'token');
      ledger.accessRevoked = true;
      expect(await code(workflow.prepareRecovery(prepared.requestId, kind, TRADER, 'token'))).toBe(
        'POOL_ACCESS_REQUIRED',
      );
      expect(await code(workflow.recover(prepared.requestId, kind, TRADER, 'token', signed(recovery)))).toBe(
        'POOL_ACCESS_REQUIRED',
      );
      expect(
        (await store.pendingOwned(kind === 'DEPOSIT' ? 'deposit' : 'withdraw', recovery.preparationId, TRADER))
          .signature,
      ).toBeNull();
      expect((await workflow.submit(kind, TRADER, 'token', signed(prepared))).status).toBe('READY');
      ledger.accessRevoked = false;
      store.paused = true;
      vi.spyOn(store, 'pendingOwned').mockResolvedValueOnce(unsigned);
      expect((await workflow.submit(kind, TRADER, 'token', signed(prepared))).status).toBe('READY');
      expect((await workflow.recover(prepared.requestId, kind, TRADER, 'token', signed(recovery))).status).toBe(
        'RECOVERED',
      );
      store.paused = false;
    }
    expect(ledger.submissions).toBe(2);
    expect(ledger.recoveries).toBe(2);
  });

  it('an unknown submission recovers its evidence after a restart without replay', async () => {
    const prepared = await prepare('DEPOSIT');
    ledger.failure = new Error('response lost');
    expect((await workflow.submit('DEPOSIT', TRADER, 'token', signed(prepared))).status).toBe('UNRESOLVED');
    await workflow.submit('DEPOSIT', TRADER, 'token', signed(prepared));
    await workflow.reconcile();
    expect(store.get(prepared.requestId).status).toBe('UNRESOLVED');
    ledger.evidence = ledger.confirmation('READY');
    await new LiquidityWorkflow(new WalletWorkflow(store, ledger, store, SILENT_LOG, clock.read)).reconcile();
    expect(store.get(prepared.requestId).status).toBe('READY');
    expect(ledger.submissions).toBe(1);
  });

  it('an expired recovery shows only the remaining effects and requires terminal evidence', async () => {
    const prepared = await prepare('WITHDRAW');
    await workflow.submit('WITHDRAW', TRADER, 'token', signed(prepared));
    expect(await code(workflow.prepareRecovery(prepared.requestId, 'WITHDRAW', TRADER, 'token'))).toBe(
      'DEADLINE_NOT_ELAPSED',
    );
    clock.now = epochNanos(prepared.terms.settlementDeadline);
    const recover = await workflow.prepareRecovery(prepared.requestId, 'WITHDRAW', TRADER, 'token');
    expect(recover.recoveryEffects).toEqual([
      { allocationCid: 'lp', instrument: LP, amount: '1', kind: 'RETURN_FUNDS' },
      { allocationCid: 'quote', instrument: QUOTE, amount: '0', kind: 'RELEASE_PERMISSION' },
    ]);
    ledger.failure = new Error('response lost');
    expect((await workflow.recover(prepared.requestId, 'WITHDRAW', TRADER, 'token', signed(recover))).status).toBe(
      'RECOVERY_UNRESOLVED',
    );
    await workflow.recover(prepared.requestId, 'WITHDRAW', TRADER, 'token', signed(recover));
    ledger.evidence = ledger.confirmation('RECOVERED');
    await new LiquidityWorkflow(new WalletWorkflow(store, ledger, store, SILENT_LOG, clock.read)).reconcile();
    expect(store.get(prepared.requestId).status).toBe('RECOVERED');
    expect(store.get(prepared.requestId).canRecover).toBe(false);
    expect(ledger.recoveries).toBe(1);
  });

  it.each(['DEPOSIT', 'WITHDRAW'] as const)(
    'does not offer another %s recovery after release and retains submit idempotency',
    async (kind) => {
      const prepared = await prepare(kind);
      await workflow.submit(kind, TRADER, 'token', signed(prepared));
      clock.now = epochNanos(prepared.terms.settlementDeadline);
      const recovery = await workflow.prepareRecovery(prepared.requestId, kind, TRADER, 'token');
      await workflow.recover(prepared.requestId, kind, TRADER, 'token', signed(recovery));
      clock.now = epochNanos(recovery.expiresAt) + 1n;

      expect(await code(workflow.prepareRecovery(prepared.requestId, kind, TRADER, 'token'))).toBe(
        'RECOVERY_UNAVAILABLE',
      );
      expect((await workflow.recover(prepared.requestId, kind, TRADER, 'token', signed(recovery))).status).toBe(
        'RECOVERED',
      );
      expect(ledger.recoveries).toBe(1);
    },
  );

  it('an observed settlement preserves the actual results and the wire terms stay concrete', async () => {
    const prepared = await prepare('DEPOSIT');
    await workflow.submit('DEPOSIT', TRADER, 'token', signed(prepared));
    clock.now = epochNanos(prepared.terms.settlementDeadline);
    await workflow.prepareRecovery(prepared.requestId, 'DEPOSIT', TRADER, 'token');
    const actual = {
      actualBaseIn: '10',
      actualQuoteIn: '20',
      actualBaseRefund: '0',
      actualQuoteRefund: '5',
      actualLpOut: '10',
    };
    ledger.observation = {
      status: 'SETTLED',
      allocationCids: ['base', 'quote', 'lp'],
      result: actual,
      updateId: 'settled',
      offset: 44n,
      confirmedAt: instantText(clock.now),
    };
    await workflow.reconcile();
    const request = store.get(prepared.requestId);
    expect(request.result).toEqual(actual);
    expect(await code(workflow.prepareRecovery(prepared.requestId, 'DEPOSIT', TRADER, 'token'))).toBe(
      'RECOVERY_UNAVAILABLE',
    );
    const tree = JSON.parse(jsonText(request)) as { kind: string; terms: Record<string, unknown>; result: Result };
    expect(tree.kind).toBe('DEPOSIT');
    expect(tree.terms.maxBaseAmount).toBe('10');
    expect('actualQuoteRefund' in tree.result && tree.result.actualQuoteRefund).toBe('5');
    expect('kind' in tree.terms).toBe(false);
  });
});
