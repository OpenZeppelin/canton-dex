import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import { WalletWorkflow } from '../../../src/operations/wallet-workflow.js';
import { epochNanos } from '../../../src/platform/time.js';
import { WalletJournalFixture, WalletLedgerFixture } from './wallet-fixture.js';

const NOW = epochNanos('2026-09-19T12:00:00Z');
const CLOCK = () => NOW;
const TRADER: Account = {
  id: 'trader-account',
  issuer: 'issuer',
  subject: 'trader',
  displayName: 'Trader',
  role: 'TRADER',
};
const TOKEN = 'trader-token';
const SIGNATURE = Buffer.alloc(64).toString('base64');
const SILENT_LOG = { warn: () => undefined };

describe('wallet completion observation', () => {
  let store: WalletJournalFixture<'swap'>;
  let ledger: WalletLedgerFixture;
  let workflow: WalletWorkflow;
  let end: bigint;

  beforeEach(() => {
    store = new WalletJournalFixture('swap', CLOCK);
    ledger = new WalletLedgerFixture('swap', CLOCK);
    workflow = restarted();
    end = 100n;
    vi.spyOn(ledger, 'offset').mockImplementation(() => Promise.resolve(end));
  });

  function restarted() {
    return new WalletWorkflow(store, ledger, store, SILENT_LOG, CLOCK);
  }

  async function submit() {
    const quote = await workflow.quote(
      { family: 'swap', input: { poolId: 'pool', direction: 'BaseToQuote', amountIn: '10', slippageBps: 100 } },
      TRADER,
      TOKEN,
    );
    const prepared = await workflow.prepare(
      {
        family: 'swap',
        input: {
          quoteId: quote.quoteId,
          minOut: quote.minOut,
          settlementDeadline: epochNanos(quote.settlementDeadline),
        },
      },
      TRADER,
      TOKEN,
    );
    await workflow.accept('swap', 'SUBMIT', null, TRADER, TOKEN, {
      preparationId: prepared.preparationId,
      signature: SIGNATURE,
    });
    return store.pendingOwned('swap', prepared.preparationId, TRADER);
  }

  it('observes each funded request once while the ledger end is unchanged', async () => {
    await submit();
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');

    for (let pass = 0; pass < 3; pass += 1) await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]?.[0]).toHaveLength(2);
    expect(await store.tracked()).toHaveLength(2);
  });

  it('observes a newly funded request at an already inspected ledger end', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    const added = await submit();

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith(
      [{ request: added.request, preparationId: added.preparationId, beginOffset: added.beginOffset }],
      end,
    );
  });

  it('resumes observation after ledger progress and confirms completion', async () => {
    const pending = await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    end += 1n;
    ledger.observation = ledger.confirmation('WITHDRAWN');

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
    expect(await store.tracked()).toEqual([]);
  });

  it('does not suppress observation if a development ledger restarts at an earlier offset', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    end -= 1n;

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('does not mark ledger progress that occurred during an observation as already inspected', async () => {
    await submit();
    const original = ledger.observeMany.bind(ledger);
    const observe = vi.spyOn(ledger, 'observeMany').mockImplementationOnce((pending, requestedEnd) => {
      end += 1n;
      return original(pending, requestedEnd);
    });

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('retries an interrupted observation at the same ledger end', async () => {
    await submit();
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany').mockRejectedValueOnce(new Error('participant disconnected'));

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls.map(([pending]) => pending.length)).toEqual([2, 2]);
  });

  it('retries a missing batch result without forgetting successful requests', async () => {
    const first = await submit();
    await submit();
    const observe = vi
      .spyOn(ledger, 'observeMany')
      .mockImplementationOnce((pending) =>
        Promise.resolve(
          new Map(
            pending
              .filter((work) => work.preparationId !== first.preparationId)
              .map((work) => [work.preparationId, { status: 'fulfilled', value: undefined }]),
          ),
        ),
      );

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[1]?.[0].map((work) => work.preparationId)).toEqual([first.preparationId]);
  });

  it('retries an individual observation failure without discarding other batch checkpoints', async () => {
    const first = await submit();
    await submit();
    const observe = vi
      .spyOn(ledger, 'observeMany')
      .mockImplementationOnce((pending) =>
        Promise.resolve(
          new Map(
            pending.map((work) => [
              work.preparationId,
              work.preparationId === first.preparationId
                ? { status: 'rejected', reason: new Error('Malformed receipt') }
                : { status: 'fulfilled', value: undefined },
            ]),
          ),
        ),
      );

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[1]?.[0].map((work) => work.preparationId)).toEqual([first.preparationId]);
  });

  it('retries after a failed new scan even if the ledger returns to an earlier inspected offset', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    end += 1n;
    observe.mockRejectedValueOnce(new Error('participant restarted during observation'));
    await workflow.reconcile('swap');
    end -= 1n;

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
  });

  it('retries terminal evidence at the same ledger end when saving confirmation failed', async () => {
    const pending = await submit();
    const other = await submit();
    ledger.observation = ledger.confirmation('WITHDRAWN');
    const observe = vi.spyOn(ledger, 'observeMany');
    const confirm = vi.spyOn(store, 'confirm').mockRejectedValueOnce(new Error('database unavailable'));

    await workflow.reconcile('swap');
    expect(store.get(pending.request.requestId).status).toBe('READY');
    expect(store.get(other.request.requestId).status).toBe('WITHDRAWN');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls[1]?.[0].map((work) => work.preparationId)).toEqual([pending.preparationId]);
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
  });

  it('reconstructs completion evidence after a backend restart', async () => {
    const pending = await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    ledger.observation = ledger.confirmation('WITHDRAWN');

    await restarted().reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
  });

  it('forgets requests absent from tracking before they become visible again', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    const tracked = vi.spyOn(store, 'tracked');
    await workflow.reconcile('swap');
    tracked.mockResolvedValueOnce([]);
    await workflow.reconcile('swap');

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
  });

  it('continues recovering uncertain submissions at an unchanged ledger end', async () => {
    await submit();
    ledger.failure = new Error('submission response lost');
    const uncertain = await submit();
    ledger.failure = undefined;
    const recover = vi.spyOn(ledger, 'recover');
    const observe = vi.spyOn(ledger, 'observeMany');

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');
    expect(recover).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(store.get(uncertain.request.requestId).status).toBe('UNRESOLVED');

    ledger.evidence = ledger.confirmation('READY');
    await workflow.reconcile('swap');

    expect(recover).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(store.get(uncertain.request.requestId).status).toBe('READY');
    expect(ledger.submissions).toBe(2);
  });

  it('does not discard the other family checkpoints while reconciling swap and liquidity workers', async () => {
    const swap = await submit();
    const liquidity = new WalletJournalFixture('liquidity', CLOCK);
    const liquidityLedger = new WalletLedgerFixture('liquidity', CLOCK);
    const deposits = new WalletWorkflow(liquidity, liquidityLedger, liquidity, SILENT_LOG, CLOCK);
    const quote = await deposits.quote(
      { family: 'deposit', input: { poolId: 'pool', maxBaseAmount: '10', maxQuoteAmount: '25', slippageBps: 100 } },
      TRADER,
      TOKEN,
    );
    const prepared = await deposits.prepare(
      {
        family: 'deposit',
        input: {
          quoteId: quote.quoteId,
          minLpOut: quote.minLpOut,
          minRatio: quote.minRatio,
          maxRatio: quote.maxRatio,
          settlementDeadline: epochNanos(quote.settlementDeadline),
        },
      },
      TRADER,
      TOKEN,
    );
    await deposits.accept('deposit', 'SUBMIT', null, TRADER, TOKEN, {
      preparationId: prepared.preparationId,
      signature: SIGNATURE,
    });
    const deposit = await liquidity.pendingOwned('deposit', prepared.preparationId, TRADER);
    vi.spyOn(store, 'tracked').mockImplementation((family) => Promise.resolve(family === 'swap' ? [swap] : [deposit]));
    const observe = vi.spyOn(ledger, 'observeMany');

    await workflow.reconcile();
    await workflow.reconcile();

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenCalledWith([swap], end);
    expect(observe).toHaveBeenCalledWith([deposit], end);
  });
});
