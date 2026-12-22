import type { LiquidityRequestState, WithdrawalRequest } from '@canton-dex/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { OperatorWithdrawalRequests } from './OperatorWithdrawalRequests';

const pool = createPoolForTest('btc-pool', 'dCBTC');
const createRequest = (requestId: string, state: LiquidityRequestState = { status: 'pending' }): WithdrawalRequest => ({
  requestId,
  traderAccountId: 'trader-account',
  partyId: 'trader::party',
  poolId: pool.poolId,
  lpAmount: '7.5',
  toleranceBps: 50,
  createdAt: '2026-12-07T10:00:00Z',
  ...state,
});
const givenUp = { outcome: 'not-settled', reason: 'Deadline', cause: 'Expired', funds: 'locked' } as const;

it('lists the requests with their pool, LP, tolerance and settlement, and loads older ones', async () => {
  const client = createClientForTest();
  client.withdrawalRequests.listWithdrawalRequests
    .mockResolvedValueOnce({ items: [createRequest('first-request')], nextCursor: 'first-request', pools: [pool] })
    .mockResolvedValueOnce({
      items: [createRequest('older-request', { status: 'confirmed', result: givenUp })],
      nextCursor: null,
      pools: [pool],
    });
  render(<OperatorWithdrawalRequests client={client} />);
  const table = within(await screen.findByRole('table', { name: 'Withdrawal requests' }));
  expect(table.getByText('dCBTC/cUSDC')).toBeDefined();
  expect(table.getByTitle('trader::party').textContent).toBe('trader…arty');
  expect(table.getByText('7.5 LP')).toBeDefined();
  expect(table.getByText('0.5% tolerance')).toBeDefined();
  expect(table.getByText('Not started')).toBeDefined();
  expect(table.getByText('Unconfirmed')).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('2 requests loaded')).toBeDefined();
  expect(screen.getByText('Not settled').title).toBe('Not settled (Expired), funds locked');
  expect(screen.getByText('LP locked')).toBeDefined();
  expect(client.withdrawalRequests.listWithdrawalRequests).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: 'first-request' }),
  );
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
});

it('opens the details of a request from its row, with its IDs in full and its settlement result', async () => {
  const client = createClientForTest();
  client.withdrawalRequests.listWithdrawalRequests.mockResolvedValueOnce({
    items: [createRequest('withdrawal-request', { status: 'confirmed', result: givenUp })],
    nextCursor: null,
    pools: [pool],
  });
  render(<OperatorWithdrawalRequests client={client} />);
  const table = within(await screen.findByRole('table', { name: 'Withdrawal requests' }));
  expect(table.getByRole('button', { name: 'Details for request with…uest' }).title).toBe('withdrawal-request');
  fireEvent.click(table.getByText('7.5 LP'));

  const dialog = within(screen.getByRole('dialog', { name: 'Withdrawal request with…uest' }));
  expect(dialog.getAllByRole('term').map(({ textContent }) => textContent)).toEqual([
    'LP amount',
    'Tolerance',
    'Lock status',
    'Request ID',
    'Trader party',
    'Trader account',
    'Pool',
    'Pool ID',
  ]);
  expect(dialog.getAllByRole('definition').map(({ textContent }) => textContent)).toEqual([
    '7.5 LP',
    '0.5%',
    'LP locked',
    'withdrawal-request',
    'trader::party',
    'trader-account',
    'dCBTC/cUSDC',
    'btc-pool',
  ]);
  expect(dialog.getByText('Not settled (Expired), funds locked')).toBeDefined();
  expect(dialog.getByText('The settlement deadline passed before the pool settled the request.')).toBeDefined();
  expect(client.withdrawalRequests.listWithdrawalRequests).toHaveBeenCalledOnce();
});

it('searches and reports an empty result', async () => {
  const client = createClientForTest();
  client.withdrawalRequests.listWithdrawalRequests
    .mockResolvedValueOnce({ items: [createRequest('first-request')], nextCursor: null, pools: [pool] })
    .mockResolvedValueOnce({ items: [], nextCursor: null, pools: [pool] });
  render(<OperatorWithdrawalRequests client={client} />);
  await screen.findByRole('table', { name: 'Withdrawal requests' });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search requests' }), { target: { value: ' missing ' } });
  fireEvent.submit(screen.getByRole('search', { name: 'Withdrawal requests' }));
  expect(await screen.findByText('No matching requests.')).toBeDefined();
  expect(client.withdrawalRequests.listWithdrawalRequests).toHaveBeenLastCalledWith(
    expect.objectContaining({ search: 'missing' }),
  );
});

it('reports a failed read and recovers on retry', async () => {
  const client = createClientForTest();
  client.withdrawalRequests.listWithdrawalRequests
    .mockRejectedValueOnce(new Error('Requests unavailable'))
    .mockResolvedValueOnce({ items: [], nextCursor: null, pools: [pool] });
  render(<OperatorWithdrawalRequests client={client} />);
  await screen.findByText('Requests unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No withdrawal requests yet.')).toBeDefined();
});
