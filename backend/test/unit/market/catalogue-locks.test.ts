import { Mutex } from 'async-mutex';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PriceSource } from '../../../src/market/model.js';
import { MarketWorkflow } from '../../../src/market/workflow.js';
import { NotFound, Unavailable } from '../../../src/platform/errors.js';
import { MemoryMarket, NOW, POOL } from './fixtures.js';

afterEach(() => vi.restoreAllMocks());

function setup() {
  const store = new MemoryMarket();
  const livePool = vi.fn(() => Promise.reject(new Unavailable('Canton unavailable')));
  const priceRead = vi.fn<PriceSource['price']>(() => Promise.resolve(null));
  const restore = vi.fn<PriceSource['restore']>((saved) => saved);
  const prices: PriceSource = { sourceId: () => 'test-observation', price: priceRead, restore };
  const workflow = new MarketWorkflow(store, prices, livePool, () => Date.parse(NOW));
  return { store, livePool, priceRead, restore, workflow };
}

describe('market catalogue reads and lock lifetime', () => {
  it('materializes and reads history from the saved pool during a ledger outage', async () => {
    const { store, livePool, priceRead, restore, workflow } = setup();
    const read = vi.spyOn(store, 'pool');
    const materialize = vi.spyOn(store, 'materialize');

    await expect(workflow.history(POOL.poolId, 'previous-page', 25)).resolves.toEqual({
      poolId: POOL.poolId,
      items: [],
      nextCursor: null,
    });

    expect(read).toHaveBeenCalledWith(POOL.poolId);
    expect(materialize).toHaveBeenCalledWith(POOL);
    expect(store.historyCalls).toEqual([{ id: POOL.poolId, before: 'previous-page', limit: 25 }]);
    expect(livePool).not.toHaveBeenCalled();
    expect(priceRead).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it('reads seven days of stored prices during a ledger outage without USD prices', async () => {
    const { store, livePool, priceRead, restore, workflow } = setup();
    const read = vi.spyOn(store, 'pool');
    const materialize = vi.spyOn(store, 'materialize');
    const locks = vi.spyOn(Mutex.prototype, 'runExclusive');
    await expect(workflow.sparkline(POOL.poolId)).resolves.toEqual({
      poolId: POOL.poolId,
      from: '2026-10-03T12:00:00.000Z',
      to: NOW,
      items: [],
    });
    expect(read).toHaveBeenCalledWith(POOL.poolId);
    expect(materialize).not.toHaveBeenCalled();
    expect(locks).not.toHaveBeenCalled();
    expect(store.sparklineCalls).toEqual([{ id: POOL.poolId, from: '2026-10-03T12:00:00.000Z', to: NOW }]);
    expect(livePool).not.toHaveBeenCalled();
    expect(priceRead).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(store.summaries).toHaveLength(0);
  });

  it.each(['summary', 'history'] as const)(
    'releases a failed %s read before another caller retries',
    async (method) => {
      const { store, workflow } = setup();
      const locks = vi.spyOn(Mutex.prototype, 'runExclusive');
      const request = () =>
        method === 'summary' ? workflow.summary('unknown') : workflow.history('unknown', null, 25);

      await expect(request()).rejects.toBeInstanceOf(NotFound);
      await expect(request()).rejects.toBeInstanceOf(NotFound);

      expect(locks.mock.contexts).toHaveLength(2);
      expect(locks.mock.contexts[1]).not.toBe(locks.mock.contexts[0]);
      expect(store.reads).toBe(0);
      expect(store.historyCalls).toHaveLength(0);
      expect(store.sparklineCalls).toHaveLength(0);
      expect(store.summaries).toHaveLength(0);
    },
  );

  it('keeps one lock for queued callers after a failure and disposes it when all finish', async () => {
    const { store, workflow } = setup();
    const locks = vi.spyOn(Mutex.prototype, 'runExclusive');
    const firstEntered = Promise.withResolvers<undefined>();
    const firstReleased = Promise.withResolvers<undefined>();
    const secondEntered = Promise.withResolvers<undefined>();
    const secondReleased = Promise.withResolvers<undefined>();
    const read = vi
      .spyOn(store, 'pool')
      .mockImplementationOnce(async () => {
        firstEntered.resolve(undefined);
        await firstReleased.promise;
        throw new NotFound();
      })
      .mockImplementationOnce(async () => {
        secondEntered.resolve(undefined);
        await secondReleased.promise;
        return POOL;
      });

    const first = workflow.history(POOL.poolId, null, 25).catch((error: unknown) => error);
    await firstEntered.promise;
    const second = workflow.history(POOL.poolId, null, 25);
    expect(read).toHaveBeenCalledTimes(1);

    firstReleased.resolve(undefined);
    expect(await first).toBeInstanceOf(NotFound);
    await secondEntered.promise;
    const third = workflow.history(POOL.poolId, null, 25);
    expect(read).toHaveBeenCalledTimes(2);
    expect(locks.mock.contexts).toHaveLength(3);
    expect(locks.mock.contexts[1]).toBe(locks.mock.contexts[0]);
    expect(locks.mock.contexts[2]).toBe(locks.mock.contexts[0]);

    secondReleased.resolve(undefined);
    await Promise.all([second, third]);
    await workflow.history(POOL.poolId, null, 25);
    expect(locks.mock.contexts).toHaveLength(4);
    expect(locks.mock.contexts[3]).not.toBe(locks.mock.contexts[0]);
    expect(store.historyCalls).toHaveLength(3);
  });
});
