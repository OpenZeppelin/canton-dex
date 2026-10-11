import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { PoolAccessRequests } from '../features/onboarding/PoolAccessRequests';
import type { PoolAccessRequest } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { OPERATOR, POOL_ID, POOL_SUMMARY, TRADER } from './venue-fixtures';

function request(status: PoolAccessRequest['status']): PoolAccessRequest {
  return {
    id: `access-${status.toLowerCase()}`,
    poolId: POOL_ID,
    trader: TRADER.partyId!,
    displayName: `Trader ${status.toLowerCase()}`,
    status,
    createdAt: '2026-10-10T12:00:00Z',
    updatedAt: '2026-10-10T12:00:00Z',
  };
}

function renderRequests(
  rows: PoolAccessRequest[],
  decideAccessRequest?: ReturnType<typeof testClient>['governance']['decideAccessRequest'],
) {
  const client = testClient({
    pools: { list: async () => [POOL_SUMMARY] },
    governance: {
      listAccessRequests: async () => rows.map((row) => ({ ...row })),
      ...(decideAccessRequest ? { decideAccessRequest } : {}),
    },
  });
  render(
    <DexProvider client={client} session={keycloakSession(OPERATOR)}>
      <PoolAccessRequests />
    </DexProvider>,
  );
  return userEvent.setup();
}

describe('operator pool access request tabs', () => {
  it('separates active requests, decisions awaiting review and completed history', async () => {
    const statuses: PoolAccessRequest['status'][] = ['PENDING', 'APPROVING', 'APPROVED', 'REJECTED', 'FAILED'];
    const user = renderRequests(statuses.map(request));
    await screen.findByRole('table', { name: 'Pool access requests' });

    expect(screen.getByRole('tab', { name: 'All requests' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Trader pending')).toBeInTheDocument();
    expect(screen.getByText('Trader approving')).toBeInTheDocument();
    for (const status of ['approved', 'rejected', 'failed']) {
      expect(screen.queryByText(`Trader ${status}`)).not.toBeInTheDocument();
    }

    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));
    const review = screen.getByRole('table', { name: 'Pool access requests' });
    expect(within(review).getByText('Trader pending')).toBeInTheDocument();
    expect(within(review).queryByText('Trader approving')).not.toBeInTheDocument();
    expect(within(review).getByRole('button', { name: 'Approve' })).toBeEnabled();

    await user.click(screen.getByRole('tab', { name: 'History' }));
    const history = screen.getByRole('table', { name: 'Pool access requests' });
    for (const status of ['approved', 'rejected', 'failed']) {
      expect(within(history).getByText(`Trader ${status}`)).toBeInTheDocument();
    }
    expect(within(history).queryByText('Trader pending')).not.toBeInTheDocument();
    expect(within(history).queryByText('Trader approving')).not.toBeInTheDocument();
    expect(within(history).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(within(history).queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
  });

  it('moves an approved request out of the active queue and into history after refreshing', async () => {
    const pending = request('PENDING');
    const decideAccessRequest = vi.fn(async () => {
      pending.status = 'APPROVED';
      return { ...pending };
    });
    const user = renderRequests([pending], decideAccessRequest);

    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByText(pending.displayName)).not.toBeInTheDocument());
    expect(decideAccessRequest).toHaveBeenCalledExactlyOnceWith(pending.id, 'approve');

    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));
    expect(screen.queryByText(pending.displayName)).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'History' }));
    const history = await screen.findByRole('table', { name: 'Pool access requests' });
    expect(within(history).getByText(pending.displayName)).toBeInTheDocument();
    expect(within(history).getByText('Approved')).toBeInTheDocument();
    expect(within(history).queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
  });

  it('keeps a submitted approval active while confirmation is pending without asking for another decision', async () => {
    const pending = request('PENDING');
    const decideAccessRequest = vi.fn(async () => {
      pending.status = 'APPROVING';
      return { ...pending };
    });
    const user = renderRequests([pending], decideAccessRequest);

    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Confirming access')).toBeInTheDocument();
    expect(screen.getByText(pending.displayName)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));
    expect(screen.queryByText(pending.displayName)).not.toBeInTheDocument();
    expect(screen.getByText('No requests awaiting review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.queryByText(pending.displayName)).not.toBeInTheDocument();
    expect(screen.getByText('No request history yet')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'All requests' }));
    expect(screen.getByText(pending.displayName)).toBeInTheDocument();
    expect(screen.getByText('Confirming access')).toBeInTheDocument();
    expect(decideAccessRequest).toHaveBeenCalledExactlyOnceWith(pending.id, 'approve');
  });

  it('clears a search within History without switching back to the active queue', async () => {
    const approved = request('APPROVED');
    const user = renderRequests([approved]);
    expect(await screen.findByText('No active requests')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await user.type(screen.getByRole('textbox', { name: 'Search pool access requests' }), 'unknown trader');
    expect(screen.getByText('No matching requests')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: 'Search pool access requests' })).toHaveValue('');
    expect(screen.getByText(approved.displayName)).toBeInTheDocument();
  });
});
