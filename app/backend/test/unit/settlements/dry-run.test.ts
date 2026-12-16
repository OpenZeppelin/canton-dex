import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { SKIP_REASONS } from '../../../src/platform/database.js';
import { createSettlementDryRun, type DryRunOutcome } from '../../../src/settlements/dry-run.js';
import { createLaterDeadline, createPastDeadline } from '../../settlement-fixture.js';

/** A pool whose state is its supply: each request takes its amount, and the pool skips one the supply cannot cover. */
const take = (balance: number, { amount }: { amount: number }): DryRunOutcome<number> =>
  amount <= balance ? { outcome: 'settled', state: balance - amount } : { outcome: 'skipped', reason: 'ExceedsSupply' };
const toRequest = (amount: number, deadline = createLaterDeadline()) => ({ amount, deadline });
const getDeadline = ({ deadline }: ReturnType<typeof toRequest>) => deadline;
const createDryRun = (supply: number) => createSettlementDryRun(supply, getDeadline, take);

it('passes the state each settled request leaves to the next and keeps it after a skipped one', () => {
  const requests = [3, 4, 2, 1].map((amount) => toRequest(amount));
  expect(createDryRun(5)(requests)).toEqual([
    { request: requests[1], reason: 'ExceedsSupply' },
    { request: requests[3], reason: 'ExceedsSupply' },
  ]);
});

it('continues from the state the requests of the previous call left', () => {
  const dryRun = createDryRun(5);
  const later = [toRequest(2), toRequest(1)];
  expect(dryRun([toRequest(4)])).toEqual([]);
  expect(dryRun(later)).toEqual([{ request: later[0], reason: 'ExceedsSupply' }]);
});

it('skips a request past its deadline before its own checks, so the next one keeps the state', () => {
  const requests = [toRequest(3, createPastDeadline()), toRequest(4)];
  expect(createDryRun(5)(requests)).toEqual([{ request: requests[0], reason: 'Expired' }]);
});

it('knows every skip reason of the pool contract', async () => {
  const tokens = await readFile(new URL('../../../../contracts/daml/Lib/Tokens.daml', import.meta.url), 'utf8');
  const [, constructors = ''] = /data SkipReason\s*=([^]*?)deriving/.exec(tokens) ?? [];
  expect(
    constructors
      .split(/[\s|]+/)
      .filter(Boolean)
      .toSorted(),
  ).toEqual(SKIP_REASONS.toSorted());
});
