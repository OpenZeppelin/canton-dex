import { BACKGROUND_POLL_MS } from '../app/polling';
import type { TaggedRequest } from '@canton-dex/client';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider } from '../app/runtime';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { keycloakSession, testClient } from './clients';
import { goTo } from './flows';
import { testWallet } from './wallets';
import {
  BALANCES,
  BTC,
  DEPOSIT_PREPARATION,
  FAUCET_AVAILABLE,
  LP,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARATION,
  QUOTE,
  TRADER,
  deposit,
  onboarded,
  swap,
  withdrawal,
} from './venue-fixtures';

const STORAGE_KEY = `dex:workspace:keycloak:${TRADER.accountId}:${TRADER.role}`;
const DEPOSIT_ID = 'deposit-older-than-first-page';
const WITHDRAWAL_ID = 'withdrawal-older-than-first-page';
const SWAP_ID = 'swap-older-than-first-page';

afterEach(() => vi.useRealTimers());

async function pollNotifications() {
  await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
}

async function clockAction(action: () => Promise<unknown>) {
  await action();
  await act(async () => {});
}

function requestStatus(item: TaggedRequest, status: 'SUBMITTING' | 'READY' | 'SETTLED'): TaggedRequest {
  const updatedAt = `2026-10-10T12:00:${status === 'SUBMITTING' ? '00' : status === 'READY' ? '10' : '20'}Z`;
  if (item.type === 'swap') return { ...item, request: { ...item.request, status, updatedAt, canWithdraw: false } };
  if (item.type === 'deposit') return { ...item, request: { ...item.request, status, updatedAt, canRecover: false } };
  return { ...item, request: { ...item.request, status, updatedAt, canRecover: false } };
}

function selectedRequest(type: TaggedRequest['type']): TaggedRequest {
  if (type === 'swap') {
    return { type, request: swap({ swapId: SWAP_ID, status: 'EXPIRED', canWithdraw: true }) };
  }
  if (type === 'deposit') {
    return {
      type,
      request: deposit({
        requestId: DEPOSIT_ID,
        status: 'EXPIRED',
        canRecover: true,
      }),
    };
  }
  return {
    type,
    request: withdrawal({
      requestId: WITHDRAWAL_ID,
      status: 'EXPIRED',
      canRecover: true,
    }),
  };
}

function fixture(type: TaggedRequest['type'], hasAccess = true) {
  const selected = selectedRequest(type);
  const requestId = selected.type === 'swap' ? selected.request.swapId : selected.request.requestId;
  const symbol = type === 'withdraw' ? 'LP' : 'BTC';
  const instrument = type === 'withdraw' ? LP : BTC;
  const latestSwaps = Array.from({ length: 20 }, (_, index) =>
    swap({ swapId: `new-swap-${index}`, status: 'CANCELLED' }),
  );
  const latestDeposits = Array.from({ length: 20 }, (_, index) =>
    deposit({ requestId: `new-deposit-${index}`, status: 'CANCELLED' }),
  );
  const latestWithdrawals = Array.from({ length: 20 }, (_, index) =>
    withdrawal({ requestId: `new-withdrawal-${index}`, status: 'CANCELLED' }),
  );
  const activity = vi.fn().mockResolvedValue({ items: [selected], nextCursor: null });
  const get = vi.fn().mockResolvedValue(selected.request);
  const swaps = vi
    .fn()
    .mockImplementation((query?: { status?: string }) =>
      Promise.resolve(
        query?.status === 'PREPARED'
          ? { items: [], nextCursor: null }
          : { items: latestSwaps, nextCursor: 'older-swaps' },
      ),
    );
  const deposits = vi.fn().mockResolvedValue({ items: latestDeposits, nextCursor: 'older-deposits' });
  const withdrawals = vi.fn().mockResolvedValue({
    items: latestWithdrawals,
    nextCursor: 'older-withdrawals',
  });
  const prepareRecovery = vi.fn().mockResolvedValue({
    ...DEPOSIT_PREPARATION,
    requestId,
    action: 'RECOVER',
    recoveryEffects: [
      {
        allocationCid: 'locked-allocation',
        instrument,
        amount: '0.05',
        kind: 'RETURN_FUNDS',
      },
    ],
  });
  const client = testClient({
    activity,
    onboarding: { mine: () => Promise.resolve(onboarded()) },
    pools: {
      access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess, request: null }]),
      list: () => Promise.resolve([POOL_SUMMARY]),
      get: () => Promise.resolve(POOL),
    },
    tokens: {
      balances: () =>
        Promise.resolve({
          ...BALANCES,
          balances: [
            {
              instrument,
              symbol,
              decimals: 10,
              available: '1',
              locked: '100',
              total: '101',
            },
          ],
        }),
      faucetStatus: () =>
        Promise.resolve({
          ...FAUCET_AVAILABLE,
          status: 'COMPLETED',
          updateId: null,
          error: null,
          errorCode: null,
        }),
    },
    swaps: { get, activity: swaps },
    lp: {
      positions: () => Promise.resolve({ items: [], asOfOffset: 1 }),
      getDeposit: get,
      getWithdrawal: get,
      deposits,
      withdrawals,
      prepareDepositCancellation: prepareRecovery,
      prepareWithdrawalCancellation: prepareRecovery,
    },
  });
  const show = () => (
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <App />
    </DexProvider>
  );
  return {
    client,
    show,
    get,
    activity,
    swaps,
    deposits,
    withdrawals,
    selected,
    requestId,
    symbol,
    prepareRecovery,
  };
}

describe('opening the request behind locked funds', () => {
  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'opens an older %s directly and preserves its target after a reload',
    async (type) => {
      const state = fixture(type);
      const user = userEvent.setup();
      const first = render(state.show());
      await user.click(
        await screen.findByRole('button', {
          name: new RegExp(`Show what locks ${state.symbol}$`),
        }),
      );
      const locked = await screen.findByRole('dialog', {
        name: `Locked ${state.symbol}`,
      });
      await user.click(await within(locked).findByRole('button', { name: 'Open in activity' }));
      const detail = await screen.findByRole('dialog');
      expect(within(detail).getByText(state.requestId)).toBeInTheDocument();
      expect(state.get).toHaveBeenCalledWith(state.requestId, {
        signal: expect.any(AbortSignal),
      });
      const history = type === 'swap' ? state.swaps : type === 'deposit' ? state.deposits : state.withdrawals;
      expect(
        history.mock.calls
          .filter(([query]) => query.status === undefined)
          .every(([query]) => query.cursor === undefined),
      ).toBe(true);
      expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
        name: 'trader-liquidity',
        requestId: state.requestId,
        requests: true,
        activity: type === 'swap' ? 'swaps' : type === 'deposit' ? 'deposits' : 'withdrawals',
      });

      first.unmount();
      render(state.show());
      expect(within(await screen.findByRole('dialog')).getByText(state.requestId)).toBeInTheDocument();
      await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
    },
  );

  it.each(['deposit', 'withdraw'] as const)('keeps recovery reachable for the selected older %s', async (type) => {
    const state = fixture(type);
    const user = userEvent.setup();
    render(
      <DexProvider client={state.client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <LiquidityDesk
          requestId={state.requestId}
          initialActivity={type === 'deposit' ? 'deposits' : 'withdrawals'}
          onGoToOnboarding={() => {}}
        />
      </DexProvider>,
    );
    expect(within(await screen.findByRole('dialog')).getByText(state.requestId)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Recover funds' }));
    expect(
      await screen.findByRole('dialog', {
        name: 'Review recovery · BTC / USDC',
      }),
    ).toBeInTheDocument();
    expect(state.prepareRecovery).toHaveBeenCalledWith(state.requestId);
  });

  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'shows the selected %s after access is removed while disabling recovery',
    async (type) => {
      const state = fixture(type, false);
      const prepare = type === 'swap' ? vi.spyOn(state.client.swaps, 'prepareCancellation') : state.prepareRecovery;
      const action = type === 'swap' ? 'Reclaim' : 'Recover funds';
      const user = userEvent.setup();
      render(
        <DexProvider client={state.client} session={keycloakSession(TRADER)} wallet={testWallet()}>
          <LiquidityDesk
            requestId={state.requestId}
            initialActivity={type === 'swap' ? 'swaps' : type === 'deposit' ? 'deposits' : 'withdrawals'}
            onGoToOnboarding={() => {}}
          />
        </DexProvider>,
      );
      expect(within(await screen.findByRole('dialog')).getByText(state.requestId)).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('button', { name: action })).toBeDisabled();
      expect(screen.getByRole('button', { name: action })).toHaveAccessibleDescription('Pool access is required.');
      expect(screen.getByRole('button', { name: 'Older' })).toBeEnabled();
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it('retries the selected request independently of its history page', async () => {
    const state = fixture('deposit');
    state.get.mockRejectedValueOnce(new Error('Selected request unavailable'));
    render(
      <DexProvider client={state.client} session={keycloakSession(TRADER)}>
        <LiquidityDesk requestId={state.requestId} initialActivity="deposits" onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    await screen.findByText('Selected request unavailable');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(within(await screen.findByRole('dialog')).getByText(state.requestId)).toBeInTheDocument();
    expect(state.get).toHaveBeenCalledTimes(2);
    expect(state.deposits).toHaveBeenCalledTimes(1);
  });

  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'drops a delayed selected %s when the trader leaves Activity',
    async (type) => {
      const state = fixture(type);
      let finish!: (request: TaggedRequest['request']) => void;
      state.get.mockReturnValue(
        new Promise<TaggedRequest['request']>((resolve) => {
          finish = resolve;
        }),
      );
      render(
        <DexProvider client={state.client} session={keycloakSession(TRADER)}>
          <LiquidityDesk
            requestId={state.requestId}
            initialActivity={type === 'swap' ? 'swaps' : type === 'deposit' ? 'deposits' : 'withdrawals'}
            onGoToOnboarding={() => {}}
          />
        </DexProvider>,
      );
      await waitFor(() => expect(state.get).toHaveBeenCalledOnce());
      await userEvent.setup().click(await screen.findByRole('tab', { name: 'Positions' }));
      await act(async () => finish(state.selected.request));
      expect(state.get.mock.calls[0]![1].signal.aborted).toBe(true);
      expect(screen.getByRole('tab', { name: 'Positions' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    },
  );

  it('opens the submitted swap from Trade in Positions activity without another signature', async () => {
    const state = fixture('swap');
    const submitted = swap({ swapId: SWAP_ID });
    state.get.mockResolvedValue(submitted);
    state.client.swaps.quote = vi.fn().mockResolvedValue(QUOTE);
    state.client.swaps.prepare = vi.fn().mockResolvedValue({ ...PREPARATION, swapId: SWAP_ID });
    state.client.swaps.submit = vi.fn().mockResolvedValue(submitted);
    const signTransaction = vi.fn().mockResolvedValue({
      signature: 'signed-swap',
      fingerprint: PREPARATION.publicKeyFingerprint,
    });
    const wallet = testWallet({ connect: () => Promise.resolve(), signTransaction });
    const user = userEvent.setup();
    render(
      <DexProvider client={state.client} session={keycloakSession(TRADER)} wallet={wallet}>
        <App />
      </DexProvider>,
    );
    await goTo(user, 'Trade');
    expect(screen.queryByRole('heading', { name: 'Your swaps' })).not.toBeInTheDocument();
    await user.type(await screen.findByLabelText('Amount in (BTC)'), '0.05');
    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    await user.click(await screen.findByRole('button', { name: 'View activity' }));

    const detail = await screen.findByRole('dialog');
    expect(within(detail).getByText(SWAP_ID)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('heading', { name: 'Positions' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Swaps' })).toHaveAttribute('aria-selected', 'true');
    expect(state.get).toHaveBeenCalledWith(SWAP_ID, { signal: expect.any(AbortSignal) });
    expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
      name: 'trader-liquidity',
      requests: true,
      activity: 'swaps',
      requestId: SWAP_ID,
    });
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(state.client.swaps.submit).toHaveBeenCalledOnce();
  });

  it('observes an older selected request until recovery and refreshes holdings', async () => {
    vi.useFakeTimers();
    const state = fixture('deposit');
    const balances = vi.spyOn(state.client.tokens, 'balances');
    const positions = vi.spyOn(state.client.lp, 'positions');
    if (state.selected.type !== 'deposit') throw new Error('Expected deposit fixture');
    const recovered = { ...state.selected.request, status: 'RECOVERED' as const, canRecover: false };
    let resolveRecovery!: (request: typeof recovered) => void;
    state.get.mockResolvedValueOnce(state.selected.request).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRecovery = resolve;
        }),
    );
    render(
      <DexProvider client={state.client} session={keycloakSession(TRADER)}>
        <LiquidityDesk requestId={state.requestId} initialActivity="deposits" onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    await act(async () => {});
    const detail = screen.getByRole('dialog');
    expect(within(detail).getByText('Deadline elapsed')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
    });
    expect(state.get).toHaveBeenCalledTimes(2);
    // The passive holdings read has completed, while the selected request's
    // answer is still pending. Its outcome must trigger another immediate read.
    const balanceReads = balances.mock.calls.length;
    const positionReads = positions.mock.calls.length;
    await act(async () => {
      resolveRecovery(recovered);
    });
    expect(within(detail).getByText('Funds recovered')).toBeInTheDocument();
    expect(balances).toHaveBeenCalledTimes(balanceReads + 1);
    expect(positions).toHaveBeenCalledTimes(positionReads + 1);
    expect(state.deposits).toHaveBeenCalledTimes(1);
  });
});

describe('opening background request notifications', () => {
  it.each(['swap', 'deposit', 'withdraw'] as const)(
    'notifies a trader in Trade when an older %s queues and settles, and opens that request',
    async (type) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const state = fixture(type);
      let current = requestStatus(state.selected, 'SUBMITTING');
      state.activity.mockImplementation((query?: { unfinished?: boolean }) =>
        Promise.resolve({ items: query?.unfinished ? [current] : [], nextCursor: null }),
      );
      state.get.mockImplementation(() => Promise.resolve(current.request));
      window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ name: 'trader-swap' }));
      render(state.show());
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await act(async () => {});
      expect(screen.getByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();

      const name = type === 'swap' ? 'Swap' : type === 'deposit' ? 'Deposit' : 'Withdrawal';
      const activity = type === 'swap' ? 'swaps' : type === 'deposit' ? 'deposits' : 'withdrawals';
      const tab = type === 'swap' ? 'Swaps' : type === 'deposit' ? 'Deposits' : 'Withdrawals';
      current = requestStatus(current, 'READY');
      await pollNotifications();
      expect(screen.getByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
      const toast = screen.getByRole('status', { name: 'Updates' });
      expect(toast).toHaveTextContent(`${name} queued`);
      await clockAction(() => user.click(within(toast).getByRole('button', { name: `View: ${name} queued` })));
      await act(async () => {});
      let detail = screen.getByRole('dialog');
      expect(within(detail).getByText(state.requestId)).toBeInTheDocument();
      expect(state.get).toHaveBeenCalledWith(state.requestId, { signal: expect.any(AbortSignal) });
      expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
        name: 'trader-liquidity',
        poolId: POOL_ID,
        requests: true,
        requestId: state.requestId,
        activity,
      });

      await clockAction(() => user.keyboard('{Escape}'));
      expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
      await clockAction(() => goTo(user, 'Trade'));
      current = requestStatus(current, 'SETTLED');
      await pollNotifications();
      expect(screen.getByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
      expect(toast).toHaveTextContent(`${name} settled`);
      await clockAction(() => user.click(within(toast).getByRole('button', { name: `View: ${name} settled` })));
      await act(async () => {});
      detail = screen.getByRole('dialog');
      expect(within(detail).getByText(state.requestId)).toBeInTheDocument();
      expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
        requestId: state.requestId,
        requests: true,
        activity,
      });

      await clockAction(() => user.keyboard('{Escape}'));
      await clockAction(() => user.click(screen.getByRole('button', { name: 'Notifications' })));
      const center = screen.getByRole('dialog', { name: 'Notifications' });
      expect(within(center).getAllByRole('listitem')).toHaveLength(2);
      expect(within(center).getByText(`${name} queued`)).toBeInTheDocument();
      await clockAction(() => user.click(within(center).getByRole('button', { name: `View: ${name} settled` })));
      await act(async () => {});
      expect(within(screen.getByRole('dialog')).getByText(state.requestId)).toBeInTheDocument();
      const history = type === 'swap' ? state.swaps : type === 'deposit' ? state.deposits : state.withdrawals;
      expect(
        history.mock.calls
          .filter(([query]) => query.status === undefined)
          .every(([query]) => query.cursor === undefined),
      ).toBe(true);
    },
  );

  it('opens a second swap notification while the first request remains selected in Activity', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const state = fixture('swap');
    let first = swap({ swapId: state.requestId, status: 'SUBMITTING' });
    let second = swap({ swapId: 'another-older-swap', status: 'SUBMITTING' });
    state.activity.mockImplementation((query?: { unfinished?: boolean }) =>
      Promise.resolve({
        items: query?.unfinished
          ? [
              { type: 'swap', request: first },
              { type: 'swap', request: second },
            ]
          : [],
        nextCursor: null,
      }),
    );
    state.get.mockImplementation((id: string) => Promise.resolve(id === first.swapId ? first : second));
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ name: 'trader-swap' }));
    render(state.show());
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await act(async () => {});

    first = { ...first, status: 'READY', updatedAt: '2026-10-10T12:00:10Z' };
    await pollNotifications();
    await clockAction(() => user.click(screen.getByRole('button', { name: 'View: Swap queued' })));
    await act(async () => {});
    expect(within(screen.getByRole('dialog')).getByText(first.swapId)).toBeInTheDocument();
    await clockAction(() => user.keyboard('{Escape}'));

    second = { ...second, status: 'READY', updatedAt: '2026-10-10T12:00:20Z' };
    await pollNotifications();
    await clockAction(() => user.click(screen.getByRole('button', { name: 'View: Swap queued' })));
    await act(async () => {});
    const detail = screen.getByRole('dialog');
    expect(within(detail).getByText(second.swapId)).toBeInTheDocument();
    expect(within(detail).queryByText(first.swapId)).not.toBeInTheDocument();
    expect(state.get).toHaveBeenCalledWith(second.swapId, { signal: expect.any(AbortSignal) });
    expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
      name: 'trader-liquidity',
      requests: true,
      activity: 'swaps',
      requestId: second.swapId,
    });
  });
});
