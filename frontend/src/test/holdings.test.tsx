import { BACKGROUND_POLL_MS } from '../app/polling';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaggedRequest } from '@canton-dex/client';
import { DexProvider } from '../app/runtime';
import { Holdings } from '../features/dashboard/Holdings';
import type { DexClient } from '../lib/api/port';
import type { TokenBalances } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { testWallet } from './wallets';
import {
  BALANCES,
  BTC,
  deposit,
  LP,
  POOL,
  POOL_ID,
  PREPARATION,
  TRADER,
  swap,
  USDC,
  withdrawal,
} from './venue-fixtures';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const LOCKED: TokenBalances = {
  ...BALANCES,
  balances: [
    {
      instrument: BTC,
      symbol: 'BTC',
      decimals: 8,
      available: '0.05',
      locked: '0.05',
      total: '0.1',
    },
    ...BALANCES.balances.slice(1),
  ],
};

function holdings(parts: Parameters<typeof testClient>[0], items: readonly TaggedRequest[]) {
  const sign = vi.fn(async () => 'signature');
  const onOpenActivity = vi.fn();
  const balances = vi.fn<DexClient['tokens']['balances']>(() => Promise.resolve(LOCKED));
  const client = testClient({
    activity: () => Promise.resolve({ items, nextCursor: null }),
    ...parts,
    tokens: { balances, ...parts.tokens },
  });
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
      <Holdings signer={{ sign }} openPoolIds={[POOL_ID]} onOpenActivity={onOpenActivity} />
    </DexProvider>,
  );
  return { user: userEvent.setup(), sign, onOpenActivity, balances };
}

describe('locked holdings', () => {
  it('open the requests that lock them, and offer no reclaim before the deadline', async () => {
    const queued: TaggedRequest = {
      type: 'swap',
      request: swap({ status: 'READY' }),
    };
    const { user, onOpenActivity } = holdings({}, [queued]);

    await user.click(
      await screen.findByRole('button', {
        name: '0.05 locked. Show what locks BTC',
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText(`Swap · ${POOL.name}`)).toBeInTheDocument();
    expect(within(dialog).getByText('Queued for settlement')).toBeInTheDocument();
    expect(within(dialog).getByText(/^The settlement deadline is in /)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Open in activity' }));
    expect(onOpenActivity).toHaveBeenCalledExactlyOnceWith(queued);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('reclaim a swap whose deadline has passed, then read the holdings again', async () => {
    const expired = swap({
      status: 'EXPIRED',
      canWithdraw: true,
      settlementDeadline: '2026-01-01T00:00:00Z',
    });
    const prepareCancellation = vi.fn(() => Promise.resolve({ ...PREPARATION, action: 'WITHDRAW' as const }));
    const submitCancellation = vi.fn(() => Promise.resolve(swap({ status: 'WITHDRAWING' })));
    const { user, sign, balances } = holdings({ swaps: { prepareCancellation, submitCancellation } }, [
      { type: 'swap', request: expired },
    ]);

    await user.click(
      await screen.findByRole('button', {
        name: '0.05 locked. Show what locks BTC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText('Deadline elapsed')).toBeInTheDocument();
    const reads = balances.mock.calls.length;
    await user.click(within(dialog).getByRole('button', { name: 'Reclaim' }));

    await waitFor(() =>
      expect(submitCancellation).toHaveBeenCalledWith(expired.swapId, {
        preparationId: PREPARATION.preparationId,
        signature: 'signature',
      }),
    );
    expect(prepareCancellation).toHaveBeenCalledWith(expired.swapId);
    expect(sign).toHaveBeenCalledOnce();
    await waitFor(() => expect(balances.mock.calls.length).toBeGreaterThan(reads));
  });

  it('keeps the ledger balance separate from listed request amounts without inventing older requests', async () => {
    const { user } = holdings(
      {
        tokens: {
          balances: () =>
            Promise.resolve({
              ...LOCKED,
              balances: [{ ...LOCKED.balances[0]!, locked: '0.08' }],
            }),
        },
      },
      [{ type: 'swap', request: swap({ status: 'READY' }) }],
    );

    await user.click(
      await screen.findByRole('button', {
        name: '0.08 locked. Show what locks BTC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText('0.08 BTC locked.')).toBeInTheDocument();
    expect(within(dialog).getByText(/^Requested: 0.05 BTC/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/older than|0.03 BTC|More requests/)).not.toBeInTheDocument();
  });

  it('labels an unconfirmed submission as a requested amount without adding it to the locked balance', async () => {
    const { user } = holdings({}, [
      { type: 'swap', request: swap({ status: 'READY' }) },
      {
        type: 'swap',
        request: swap({
          swapId: 'pending',
          status: 'SUBMITTING',
          amountIn: '0.07',
          allocationCids: [],
        }),
      },
    ]);

    await user.click(
      await screen.findByRole('button', {
        name: '0.05 locked. Show what locks BTC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText('Funding has not been confirmed.')).toBeInTheDocument();
    expect(within(dialog).getByText(/^Requested: 0.07 BTC/)).toBeInTheDocument();
    expect(within(dialog).getByText('0.05 BTC locked.')).toBeInTheDocument();
    expect(within(dialog).queryByText(/0.12 BTC|0.07 BTC locked/)).not.toBeInTheDocument();
  });

  it('keeps original deposit inputs distinct from a smaller balance during partial recovery', async () => {
    const request = deposit({ status: 'RECOVERY_UNRESOLVED' });
    const { user } = holdings(
      {
        tokens: {
          balances: () =>
            Promise.resolve({
              ...LOCKED,
              balances: [{ ...LOCKED.balances[0]!, locked: '0.02' }],
            }),
        },
      },
      [
        {
          type: 'deposit',
          request: {
            ...request,
            terms: { ...request.terms, maxBaseAmount: '0.05' },
          },
        },
      ],
    );

    await user.click(
      await screen.findByRole('button', {
        name: '0.02 locked. Show what locks BTC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText(/^Requested: 0.05 BTC/)).toBeInTheDocument();
    expect(within(dialog).getByText('0.02 BTC locked.')).toBeInTheDocument();
    expect(within(dialog).getByText(/can differ from funds still locked/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();
  });

  it('shows a deposit quote input and navigates with the deposit request', async () => {
    const original = deposit({ status: 'EXPIRED', canRecover: true });
    const item: TaggedRequest = {
      type: 'deposit',
      request: {
        ...original,
        terms: {
          ...original.terms,
          maxQuoteAmount: '100',
          settlementDeadline: '2026-01-01T00:00:00Z',
        },
      },
    };
    const { user, onOpenActivity } = holdings(
      {
        tokens: {
          balances: () =>
            Promise.resolve({
              ...LOCKED,
              balances: [
                {
                  instrument: USDC,
                  symbol: 'USDC',
                  decimals: 6,
                  available: '200',
                  locked: '100',
                  total: '300',
                },
              ],
            }),
        },
      },
      [item],
    );

    await user.click(
      await screen.findByRole('button', {
        name: '100.00 locked. Show what locks USDC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked USDC' });
    expect(await within(dialog).findByText(/^Requested: 100.00 USDC/)).toBeInTheDocument();
    expect(within(dialog).getByText('You can recover it from your activity.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Open in activity' }));
    expect(onOpenActivity).toHaveBeenCalledExactlyOnceWith(item);
  });

  it('shows the withdrawal LP input and keeps its recovery in activity', async () => {
    const original = withdrawal({ status: 'EXPIRED', canRecover: true });
    const item: TaggedRequest = {
      type: 'withdraw',
      request: {
        ...original,
        terms: {
          ...original.terms,
          lpAmount: '20',
          settlementDeadline: '2026-01-01T00:00:00Z',
        },
      },
    };
    const { user, onOpenActivity } = holdings(
      {
        tokens: {
          balances: () =>
            Promise.resolve({
              ...LOCKED,
              balances: [
                {
                  instrument: LP,
                  symbol: 'LP',
                  decimals: 10,
                  available: '10',
                  locked: '20',
                  total: '30',
                },
              ],
            }),
        },
      },
      [item],
    );

    await user.click(
      await screen.findByRole('button', {
        name: '20.00 locked. Show what locks LP',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked LP' });
    expect(await within(dialog).findByText(/^Requested: 20.00 LP/)).toBeInTheDocument();
    expect(within(dialog).getByText(`Withdrawal · ${POOL.name}`)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Open in activity' }));
    expect(onOpenActivity).toHaveBeenCalledExactlyOnceWith(item);
  });

  it('mentions further activity only when the venue supplies an older cursor', async () => {
    const { user } = holdings(
      {
        activity: () =>
          Promise.resolve({
            items: [{ type: 'swap', request: swap({ status: 'READY' }) }],
            nextCursor: 'swap:older',
          }),
      },
      [],
    );
    await user.click(
      await screen.findByRole('button', {
        name: '0.05 locked. Show what locks BTC',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText('More requests are available in your activity.')).toBeInTheDocument();
    expect(within(dialog).queryByText(/older than|0.03 BTC/)).not.toBeInTheDocument();
  });

  it('refreshes reclaim availability when the deadline passes with the dialog still open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-09T12:00:00Z'));
    const deadline = Date.now() + 1_500;
    const activity = vi.fn<DexClient['activity']>(() =>
      Promise.resolve({
        items: [
          {
            type: 'swap',
            request: swap({
              status: 'READY',
              settlementDeadline: new Date(deadline).toISOString(),
              canWithdraw: Date.now() >= deadline,
            }),
          },
        ],
        nextCursor: null,
      }),
    );
    await act(async () => {
      holdings({ activity }, []);
    });
    fireEvent.click(screen.getByRole('button', { name: '0.05 locked. Show what locks BTC' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const dialog = screen.getByRole('dialog', { name: 'Locked BTC' });
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(within(dialog).getByRole('button', { name: 'Reclaim' })).toBeEnabled();
    expect(activity.mock.calls.length).toBeGreaterThan(1);
  });

  it('refreshes holdings and removes settled requests while the dialog remains open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-09T12:00:00Z'));
    let settled = false;
    const first = swap({ swapId: 'first', status: 'READY', amountIn: '0.03' });
    const second = swap({
      swapId: 'second',
      status: 'READY',
      amountIn: '0.02',
    });
    const balances = vi.fn<DexClient['tokens']['balances']>(() =>
      Promise.resolve(
        settled
          ? {
              ...LOCKED,
              balances: [{ ...LOCKED.balances[0]!, locked: '0.02', available: '0.08' }],
            }
          : LOCKED,
      ),
    );
    const activity: DexClient['activity'] = () =>
      Promise.resolve({
        items: [
          {
            type: 'swap',
            request: settled ? { ...first, status: 'SETTLED', updateId: 'settled' } : first,
          },
          { type: 'swap', request: second },
        ],
        nextCursor: null,
      });
    await act(async () => {
      holdings({ activity, tokens: { balances } }, []);
    });
    fireEvent.click(screen.getByRole('button', { name: '0.05 locked. Show what locks BTC' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const dialog = screen.getByRole('dialog', { name: 'Locked BTC' });
    expect(within(dialog).getByText(/^Requested: 0.03 BTC/)).toBeInTheDocument();
    const initialReads = balances.mock.calls.length;
    settled = true;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
    });

    expect(within(dialog).queryByText(/^Requested: 0.03 BTC/)).not.toBeInTheDocument();
    expect(within(dialog).getByText('0.02 BTC locked.')).toBeInTheDocument();
    expect(balances.mock.calls.length).toBeGreaterThan(initialReads);
  });

  it('observes an uncertain reclaim until the ledger confirms the funds were returned', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-09T12:00:00Z'));
    let request = swap({
      status: 'EXPIRED',
      canWithdraw: true,
      settlementDeadline: '2026-01-01T00:00:00Z',
    });
    let returned = false;
    let available = '0.1';
    const activity: DexClient['activity'] = () =>
      Promise.resolve({ items: [{ type: 'swap', request }], nextCursor: null });
    const balances: DexClient['tokens']['balances'] = () =>
      Promise.resolve(
        returned
          ? {
              ...LOCKED,
              balances: [{ ...LOCKED.balances[0]!, locked: '0', available }],
            }
          : LOCKED,
      );
    await act(async () => {
      holdings(
        {
          activity,
          tokens: { balances },
          swaps: {
            prepareCancellation: () => Promise.resolve({ ...PREPARATION, action: 'WITHDRAW' }),
            submitCancellation: () => {
              request = {
                ...request,
                status: 'WITHDRAWAL_UNRESOLVED',
                canWithdraw: false,
              };
              return Promise.reject(new Error('Reclaim response was lost'));
            },
          },
        },
        [],
      );
    });
    fireEvent.click(screen.getByRole('button', { name: '0.05 locked. Show what locks BTC' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Reclaim',
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(within(screen.getByRole('dialog')).getByText('Confirming reclaim')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByText('Reclaim response was lost')).toBeInTheDocument();
    request = { ...request, status: 'WITHDRAWN' };
    returned = true;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(screen.queryByRole('button', { name: /locked\. Show what locks BTC/ })).not.toBeInTheDocument();
    const dialog = screen.getByRole('dialog', { name: 'Locked BTC' });
    expect(within(dialog).getByText('Your locked assets have been reclaimed.')).toBeInTheDocument();
    expect(within(dialog).queryByText('Reclaim response was lost')).not.toBeInTheDocument();
    expect(within(dialog).getByText('0.00 BTC locked.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();
    expect(screen.getByText('0.10')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Holdings' })).toHaveFocus();
    available = '10.1';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
    });
    expect(screen.getByText('10.10')).toBeInTheDocument();
  });
});
