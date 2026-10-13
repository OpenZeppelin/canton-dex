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

  it('passes every tracked request on every reconciliation at an unchanged ledger end', async () => {
    await submit();
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    const offset = vi
      .spyOn(ledger, 'offset')
      .mockClear()
      .mockRejectedValue(new Error('Unexpected observation offset read'));

    for (let pass = 0; pass < 3; pass += 1) await workflow.reconcile('swap');

    const tracked = await store.tracked();
    expect(tracked).toHaveLength(2);
    expect(observe.mock.calls).toEqual(Array.from({ length: 3 }, () => ['swap', tracked]));
    expect(offset).not.toHaveBeenCalled();
  });

  it('passes empty tracking for cleanup without asking for the ledger end', async () => {
    const observe = vi.spyOn(ledger, 'observeMany');
    const offset = vi.spyOn(ledger, 'offset').mockRejectedValue(new Error('participant unavailable'));

    await workflow.reconcile('swap');

    expect(offset).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]?.[0]).toBe('swap');
    expect(observe.mock.calls[0]?.[1]).toEqual([]);
    expect(observe.mock.calls[0]?.[2]).toBeUndefined();
  });

  it('does not query ownership or recovery for an empty family and still retires observation evidence', async () => {
    const poolIds = vi.fn().mockRejectedValue(new Error('Unexpected ownership read'));
    workflow = new WalletWorkflow(store, ledger, store, SILENT_LOG, CLOCK, {
      poolIds,
      ownsCommand: () => Promise.resolve(false),
    });
    const recover = vi.spyOn(ledger, 'recover');
    const observe = vi.spyOn(ledger, 'observeMany');
    const offset = vi.spyOn(ledger, 'offset');

    await workflow.reconcile('swap');
    await workflow.reconcile('liquidity');

    expect(poolIds).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(offset).not.toHaveBeenCalled();
    expect(observe.mock.calls).toEqual([
      ['swap', []],
      ['liquidity', []],
    ]);
  });

  it('checks current ownership on every nonempty pass before observing or confirming requests', async () => {
    const pending = await submit();
    const poolIds = vi.fn<() => Promise<string[]>>().mockResolvedValue(['pool']);
    workflow = new WalletWorkflow(store, ledger, store, SILENT_LOG, CLOCK, {
      poolIds,
      ownsCommand: () => Promise.resolve(false),
    });
    const observe = vi.spyOn(ledger, 'observeMany');
    const confirm = vi.spyOn(store, 'confirm');
    await workflow.reconcile('swap');
    expect(observe.mock.calls[0]?.[1]).toHaveLength(1);
    ledger.observation = ledger.confirmation('WITHDRAWN');
    poolIds.mockRejectedValueOnce(new Error('Ownership unavailable'));

    await expect(workflow.reconcile('swap')).rejects.toThrow('Ownership unavailable');
    expect(observe).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    poolIds.mockResolvedValueOnce([]);
    await workflow.reconcile('swap');
    expect(observe).toHaveBeenLastCalledWith('swap', []);
    expect(confirm).not.toHaveBeenCalled();

    await workflow.reconcile('swap');
    expect(poolIds).toHaveBeenCalledTimes(4);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
  });

  it('observes a newly funded request at an already inspected ledger end', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    await submit();

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith('swap', await store.tracked());
    expect(observe.mock.calls[1]?.[1]).toHaveLength(2);
  });

  it('passes changed request evidence bindings even when the ledger end is unchanged', async () => {
    const pending = await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    store.requests.set(pending.request.requestId, {
      ...pending.request,
      allocationCids: ['replacement-input', 'replacement-output'],
    });

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe).toHaveBeenLastCalledWith('swap', await store.tracked());
    expect(observe.mock.calls[1]?.[1][0]?.request.allocationCids).toEqual(['replacement-input', 'replacement-output']);
  });

  it('resumes observation after ledger progress and confirms completion', async () => {
    const pending = await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    end += 1n;
    ledger.observation = ledger.confirmation('WITHDRAWN');

    await workflow.reconcile('swap');
    const offset = vi.spyOn(ledger, 'offset');
    offset.mockClear();
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls[2]?.[0]).toBe('swap');
    expect(observe.mock.calls[2]?.[1]).toEqual([]);
    expect(observe.mock.calls[2]?.[2]).toBeUndefined();
    expect(offset).not.toHaveBeenCalled();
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
    const offset = vi.spyOn(ledger, 'offset').mockClear();
    const original = ledger.observeMany.bind(ledger);
    const observe = vi.spyOn(ledger, 'observeMany').mockImplementationOnce((family, pending, requestedEnd) => {
      end += 1n;
      return original(family, pending, requestedEnd);
    });

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(observe.mock.calls.map(([, , requestedEnd]) => requestedEnd)).toEqual([undefined, undefined]);
    expect(offset).not.toHaveBeenCalled();
  });

  it('retries an interrupted observation at the same ledger end', async () => {
    await submit();
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany').mockRejectedValueOnce(new Error('participant disconnected'));

    await workflow.reconcile('swap');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls.map(([, pending]) => pending.length)).toEqual([2, 2, 2]);
  });

  it('does not confirm a missing batch result and still saves other results', async () => {
    const first = await submit();
    const other = await submit();
    const confirmation = ledger.confirmation('WITHDRAWN');
    const confirm = vi.spyOn(store, 'confirm');
    const observe = vi
      .spyOn(ledger, 'observeMany')
      .mockImplementationOnce((_family, pending) =>
        Promise.resolve(
          new Map(
            pending
              .filter((work) => work.preparationId !== first.preparationId)
              .map((work) => [work.preparationId, { status: 'fulfilled', value: confirmation }]),
          ),
        ),
      );

    await workflow.reconcile('swap');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(other.preparationId, confirmation);
    expect(store.get(first.request.requestId).status).toBe('READY');
    expect(store.get(other.request.requestId).status).toBe('WITHDRAWN');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls[1]?.[1].map((work) => work.preparationId)).toEqual([first.preparationId]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('does not confirm rejected evidence and still saves other results', async () => {
    const first = await submit();
    const other = await submit();
    const confirmation = ledger.confirmation('WITHDRAWN');
    const confirm = vi.spyOn(store, 'confirm');
    const observe = vi
      .spyOn(ledger, 'observeMany')
      .mockImplementationOnce((_family, pending) =>
        Promise.resolve(
          new Map(
            pending.map((work) => [
              work.preparationId,
              work.preparationId === first.preparationId
                ? { status: 'rejected', reason: new Error('Malformed receipt') }
                : { status: 'fulfilled', value: confirmation },
            ]),
          ),
        ),
      );

    await workflow.reconcile('swap');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(other.preparationId, confirmation);
    expect(store.get(first.request.requestId).status).toBe('READY');
    expect(store.get(other.request.requestId).status).toBe('WITHDRAWN');
    await workflow.reconcile('swap');
    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls[1]?.[1].map((work) => work.preparationId)).toEqual([first.preparationId]);
    expect(confirm).toHaveBeenCalledTimes(1);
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
    expect(observe.mock.calls[1]?.[1].map((work) => work.preparationId)).toEqual([pending.preparationId]);
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
  });

  it('passes tracking to a new workflow instance without losing completion', async () => {
    const pending = await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    await workflow.reconcile('swap');
    ledger.observation = ledger.confirmation('WITHDRAWN');

    await restarted().reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(2);
    expect(store.get(pending.request.requestId).status).toBe('WITHDRAWN');
  });

  it('passes empty tracking before requests become visible again', async () => {
    await submit();
    const observe = vi.spyOn(ledger, 'observeMany');
    const tracked = vi.spyOn(store, 'tracked');
    await workflow.reconcile('swap');
    tracked.mockResolvedValueOnce([]);
    await workflow.reconcile('swap');

    await workflow.reconcile('swap');

    expect(observe).toHaveBeenCalledTimes(3);
    expect(observe.mock.calls[1]?.[0]).toBe('swap');
    expect(observe.mock.calls[1]?.[1]).toEqual([]);
    expect(observe.mock.calls[1]?.[2]).toBeUndefined();
    expect(observe.mock.calls[2]?.[1]).toEqual(observe.mock.calls[0]?.[1]);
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
    expect(observe).toHaveBeenCalledTimes(2);
    expect(store.get(uncertain.request.requestId).status).toBe('UNRESOLVED');

    ledger.evidence = ledger.confirmation('READY');
    await workflow.reconcile('swap');

    expect(recover).toHaveBeenCalledTimes(3);
    expect(observe).toHaveBeenCalledTimes(3);
    expect(store.get(uncertain.request.requestId).status).toBe('READY');
    expect(ledger.submissions).toBe(2);
  });

  it('passes independent tracking lists and clears only the family whose requests disappeared', async () => {
    await submit();
    const swaps = await store.tracked('swap');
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
    const trackedDeposits = await liquidity.tracked('liquidity');
    let trackSwaps = true;
    vi.spyOn(store, 'tracked').mockImplementation((family) =>
      Promise.resolve(family === 'swap' ? (trackSwaps ? swaps : []) : trackedDeposits),
    );
    const observe = vi.spyOn(ledger, 'observeMany');
    const offset = vi.spyOn(ledger, 'offset').mockClear();

    await workflow.reconcile();
    await workflow.reconcile();
    trackSwaps = false;
    await workflow.reconcile();

    expect(observe).toHaveBeenCalledTimes(6);
    expect(observe).toHaveBeenCalledWith('swap', swaps);
    expect(observe.mock.calls.filter(([family]) => family === 'liquidity')).toEqual(
      Array.from({ length: 3 }, () => ['liquidity', trackedDeposits]),
    );
    const cleared = observe.mock.calls.filter(([family]) => family === 'swap').at(-1);
    expect(cleared?.[1]).toEqual([]);
    expect(cleared?.[2]).toBeUndefined();
    expect(offset).not.toHaveBeenCalled();
  });
});
