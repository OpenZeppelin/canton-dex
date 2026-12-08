import type { WithdrawalRequest } from '@canton-dex/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { OperatorWithdrawalRequests } from './OperatorWithdrawalRequests';

const pool = createPoolForTest('btc-pool', 'dCBTC');
const createRequest = (requestId: string, status: WithdrawalRequest['status'] = 'pending'): WithdrawalRequest => ({
  requestId,
  traderAccountId: 'trader-account',
  poolId: pool.poolId,
  lpAmount: '7.5',
  toleranceBps: 50,
  status,
  createdAt: '2026-12-07T10:00:00Z',
});

it('lists the requests with their pool, LP, tolerance and status, and loads older ones', async () => {
  const client = createClientForTest();
  client.withdrawalRequests.listWithdrawalRequests
    .mockResolvedValueOnce({ items: [createRequest('first-request')], nextCursor: 'first-request', pools: [pool] })
    .mockResolvedValueOnce({ items: [createRequest('older-request', 'confirmed')], nextCursor: null, pools: [pool] });
  render(<OperatorWithdrawalRequests client={client} />);
  const table = within(await screen.findByRole('table', { name: 'Withdrawal requests' }));
  expect(table.getByText('dCBTC/cUSDC')).toBeDefined();
  expect(table.getByText('7.5 LP')).toBeDefined();
  expect(table.getByText('0.5%')).toBeDefined();
  expect(table.getByText('Unconfirmed')).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('2 requests loaded')).toBeDefined();
  expect(screen.getByText('LP locked')).toBeDefined();
  expect(client.withdrawalRequests.listWithdrawalRequests).toHaveBeenLastCalledWith(
    expect.objectContaining({ cursor: 'first-request' }),
  );
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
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
