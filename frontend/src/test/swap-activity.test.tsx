import { BACKGROUND_POLL_MS } from '../app/polling';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { SwapActivity } from '../features/swap/SwapActivity';
import type { DexClient } from '../lib/api/port';
import type { Swap } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { BALANCES, POOL_ID, swap, TRADER } from './venue-fixtures';

function history({
  items = [],
  get,
  requestId,
  closed,
  onReclaimed = vi.fn(),
}: {
  items?: Swap[];
  get?: DexClient['swaps']['get'];
  requestId?: string;
  closed?: string[];
  onReclaimed?: () => void;
}) {
  const client = testClient({ swaps: { get } });
  const show = (items: Swap[]) => (
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <SwapActivity
        activity={{
          data: { items, nextCursor: null },
          error: undefined,
          loading: false,
          reload: vi.fn(),
        }}
        balances={BALANCES.balances}
        signer={{ sign: vi.fn() }}
        openPoolIds={[POOL_ID]}
        recovering={undefined}
        olderCursor={undefined}
        canShowNewer={false}
        onShowOlder={vi.fn()}
        onShowNewer={vi.fn()}
        onReclaimed={onReclaimed}
        requestId={requestId}
        closed={closed}
      />
    </DexProvider>
  );
  const view = render(show(items));
  return {
    ...view,
    showItems: (next: Swap[]) => view.rerender(show(next)),
  };
}

afterEach(() => vi.useRealTimers());

describe('swap activity', () => {
  it('retains a settled request even if a stale preparation was previously closed', () => {
    history({
      items: [swap({ status: 'SETTLED', amountOut: '2945' })],
      closed: ['swap-0001'],
    });

    expect(screen.getByRole('button', { name: 'Details for swap swap-0001' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '2,945.00 USDC' })).toBeInTheDocument();
  });

  it('opens a selected request directly when it is outside the visible history page', async () => {
    const selected = swap({ swapId: 'older-request', status: 'WITHDRAWN' });
    const get = vi.fn<DexClient['swaps']['get']>().mockResolvedValue(selected);
    history({
      items: [swap({ swapId: 'new-request', status: 'SETTLED' })],
      get,
      requestId: selected.swapId,
    });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('older-request')).toBeInTheDocument();
    expect(within(dialog).getByText('Reclaimed')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('older-request', {
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByText('Selected request')).toBeInTheDocument();
  });

  it('offers a retry when the selected request could not be read', async () => {
    const get = vi
      .fn<DexClient['swaps']['get']>()
      .mockRejectedValueOnce(new Error('Request unavailable'))
      .mockResolvedValue(swap({ swapId: 'older-request', status: 'SETTLED' }));
    const view = history({ get, requestId: 'older-request' });
    const user = userEvent.setup();

    expect(await screen.findByText('Request unavailable')).toBeInTheDocument();
    view.showItems([swap({ swapId: 'older-request', status: 'READY' })]);
    const known = await screen.findByRole('dialog');
    expect(within(known).getByText('Queued for settlement')).toBeVisible();
    await user.click(within(known).getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.getByText('Settled')).toBeVisible());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('removes an unsigned preparation when its deadline passes without another interaction', async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 500;
    history({
      items: [
        swap({
          status: 'PREPARED',
          settlementDeadline: new Date(deadline).toISOString(),
        }),
      ],
    });
    expect(screen.getByRole('button', { name: 'Details for swap swap-0001' })).toBeInTheDocument();

    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    expect(screen.queryByRole('button', { name: 'Details for swap swap-0001' })).not.toBeInTheDocument();
    expect(screen.getByText('No swaps yet')).toBeInTheDocument();
  });

  it('refreshes holdings on a selected request change without reopening its closed detail', async () => {
    vi.useFakeTimers();
    const get = vi
      .fn<DexClient['swaps']['get']>()
      .mockResolvedValueOnce(swap({ swapId: 'older-request', status: 'UNRESOLVED' }))
      .mockResolvedValue(swap({ swapId: 'older-request', status: 'READY' }));
    const changed = vi.fn();
    const view = history({ get, requestId: 'older-request', onReclaimed: changed });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => vi.advanceTimersByTimeAsync(3_000));

    expect(get).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Queued for settlement')).toBeInTheDocument();

    get.mockRejectedValue(new Error('Detail refresh unavailable'));
    view.showItems([
      swap({ swapId: 'unrelated-request', status: 'WITHDRAWN' }),
      swap({ swapId: 'older-request', status: 'SETTLED', amountOut: '2945' }),
    ]);
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(screen.getByText('Detail refresh unavailable')).toBeVisible();
    expect(screen.getByText('Settled')).toBeVisible();
    expect(screen.queryByText('Queued for settlement')).not.toBeInTheDocument();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details for swap older-request' }));
    expect(within(screen.getByRole('dialog')).getByText('2,945.00 USDC')).toBeVisible();
  });
});
