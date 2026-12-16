import { expect, it, vi } from 'vitest';
import type { SettlementKind } from '../../../src/platform/database.js';
import { startSettlementPolling, type PolledSettlementKind } from '../../../src/settlements/polling.js';
import { createUnusedDatabase } from '../../database-fixture.js';

const db = createUnusedDatabase();
const services = { db, settlementDb: createUnusedDatabase(), log: { error: vi.fn() } };

/** A kind whose queue answers `hasReady`, and whose start records how the polling composed it. */
function createKind(kind: SettlementKind, hasReady: () => Promise<boolean>) {
  const stop = vi.fn(() => Promise.resolve());
  const polled = { kind, hasReady: vi.fn(hasReady), start: vi.fn<PolledSettlementKind['start']>(() => stop) };
  const getHasOtherReady = () => polled.start.mock.calls[0]?.[1] ?? (() => Promise.resolve(false));
  return { polled, stop, getHasOtherReady };
}

it('lets liquidity and swaps check each other’s queue and counts an unreadable queue as not ready', async () => {
  const failure = new Error('Queue unreadable');
  const deposit = createKind('deposit', () => Promise.reject(failure));
  const withdrawal = createKind('withdrawal', () => Promise.resolve(true));
  const swap = createKind('swap', () => Promise.reject(failure));

  const stop = startSettlementPolling(services, [deposit.polled, withdrawal.polled, swap.polled]);
  expect([deposit, withdrawal, swap].map(({ polled }) => polled.start.mock.calls[0]?.[0])).toEqual([
    services,
    services,
    services,
  ]);
  expect(await swap.getHasOtherReady()(db, 'pool')).toBe(true);
  expect(await deposit.getHasOtherReady()(db, 'pool')).toBe(false);
  expect(await withdrawal.getHasOtherReady()(db, 'pool')).toBe(false);
  expect(services.log.error.mock.calls).toEqual([
    [{ err: failure, kind: 'deposit', poolId: 'pool' }, 'Checking the settlement queue failed'],
    [{ err: failure, kind: 'swap', poolId: 'pool' }, 'Checking the settlement queue failed'],
    [{ err: failure, kind: 'swap', poolId: 'pool' }, 'Checking the settlement queue failed'],
  ]);
  expect(withdrawal.polled.hasReady).toHaveBeenCalledOnce();

  await stop();
  expect([deposit, withdrawal, swap].map(({ stop }) => stop.mock.calls.length)).toEqual([1, 1, 1]);
});
