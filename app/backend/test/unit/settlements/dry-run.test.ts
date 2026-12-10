import { expect, it } from 'vitest';
import { dryRunRequests, type DryRunOutcome } from '../../../src/settlements/dry-run.js';
import { createLaterDeadline, createPastDeadline } from '../../settlement-fixture.js';

/** A pool whose state is its supply: each request takes its amount, and the pool skips one the supply cannot cover. */
const take = (balance: number, { amount }: { amount: number }): DryRunOutcome<number> =>
  amount <= balance ? { outcome: 'settled', state: balance - amount } : { outcome: 'skipped', reason: 'ExceedsSupply' };
const toRequest = (amount: number, deadline = createLaterDeadline()) => ({ amount, deadline });
const getDeadline = ({ deadline }: { deadline: string }) => deadline;

it('passes the state each settled request leaves to the next and keeps it after a skipped one', () => {
  const requests = [3, 4, 2, 1].map((amount) => toRequest(amount));
  expect(dryRunRequests(5, requests, getDeadline, take)).toEqual([
    { request: requests[1], reason: 'ExceedsSupply' },
    { request: requests[3], reason: 'ExceedsSupply' },
  ]);
});

it('skips a request past its deadline before its own checks, so the next one keeps the state', () => {
  const requests = [toRequest(3, createPastDeadline()), toRequest(4)];
  expect(dryRunRequests(5, requests, getDeadline, take)).toEqual([{ request: requests[0], reason: 'Expired' }]);
});
