import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { Holdings } from '../features/dashboard/Holdings';
import { PoolAccess } from '../features/dashboard/PoolAccess';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { TraderPoolPage } from '../features/pools/TraderPoolPage';
import { SwapDesk } from '../features/swap/SwapDesk';
import { SwapActivity } from '../features/swap/SwapActivity';
import { useWalletSigner } from '../features/wallet/signing';
import type { CantonWallet } from '../wallet/types';
import { WalletError } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import {
  BALANCES,
  DEPOSIT_QUOTE,
  FINGERPRINT,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARATION,
  QUOTE,
  TRADER,
  WITHDRAWAL_QUOTE,
  deposit,
  onboarded,
  position,
  swap,
} from './venue-fixtures';
import { testWallet } from './wallets';

function connection(initiallyConnected = false) {
  let connected = initiallyConnected;
  const status = vi.fn<CantonWallet['status']>(() => Promise.resolve(connected ? 'connected' : 'disconnected'));
  const connect = vi.fn<CantonWallet['connect']>(async () => {
    connected = true;
  });
  const signTransaction = vi.fn<CantonWallet['signTransaction']>();
  return {
    wallet: testWallet({ status, connect, signTransaction }),
    status,
    connect,
    signTransaction,
    disconnect() {
      connected = false;
      act(() => window.dispatchEvent(new Event('focus')));
    },
  };
}

function venue({ withPosition = false, paused = false } = {}) {
  const quoteSwap = vi.fn(async () => QUOTE);
  const prepareSwap = vi.fn();
  const submitSwap = vi.fn();
  const quoteDeposit = vi.fn(async () => DEPOSIT_QUOTE);
  const prepareDeposit = vi.fn();
  const submitDeposit = vi.fn();
  const quoteWithdrawal = vi.fn(async () => WITHDRAWAL_QUOTE);
  const prepareWithdrawal = vi.fn();
  const submitWithdrawal = vi.fn();
  const client = testClient({
    activity: async () => ({ items: [], nextCursor: null }),
    onboarding: { mine: async () => onboarded() },
    pools: {
      list: async () => [{ ...POOL_SUMMARY, paused }],
      get: async () => ({ ...POOL, paused }),
      access: async () => [{ poolId: POOL_ID, hasAccess: true, request: null }],
    },
    tokens: { balances: async () => BALANCES },
    swaps: {
      activity: async () => ({ items: [], nextCursor: null }),
      quote: quoteSwap,
      prepare: prepareSwap,
      submit: submitSwap,
    },
    lp: {
      positions: async () => ({ items: withPosition ? [position()] : [], asOfOffset: 1 }),
      deposits: async () => ({ items: [deposit({ status: 'SETTLED' })], nextCursor: null }),
      withdrawals: async () => ({ items: [], nextCursor: null }),
      quoteDeposit,
      prepareDeposit,
      submitDeposit,
      quoteWithdrawal,
      prepareWithdrawal,
      submitWithdrawal,
    },
  });
  return {
    client,
    quoteSwap,
    prepareSwap,
    submitSwap,
    quoteDeposit,
    prepareDeposit,
    submitDeposit,
    quoteWithdrawal,
    prepareWithdrawal,
    submitWithdrawal,
  };
}

function show(client: ReturnType<typeof venue>['client'], wallet: CantonWallet | null, children: ReactNode) {
  render(
    <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
      {children}
    </DexProvider>,
  );
  return userEvent.setup();
}

async function connectButton(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

describe('wallet connection before trader actions', () => {
  it('accepts the connection click while a passive check is still pending after focus returns', async () => {
    const api = venue();
    let finishProbe!: (status: 'disconnected') => void;
    const pendingProbe = new Promise<'disconnected'>((resolve) => {
      finishProbe = resolve;
    });
    const status = vi.fn<CantonWallet['status']>().mockReturnValueOnce(pendingProbe).mockResolvedValue('connected');
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const user = show(api.client, testWallet({ status, connect }), <SwapDesk onGoToOnboarding={vi.fn()} />);
    await user.type(await screen.findByLabelText('Amount in (BTC)'), '0.05');
    act(() => window.dispatchEvent(new Event('focus')));
    const button = await connectButton('Connect wallet to request a quote');
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(connect).not.toHaveBeenCalled();
    await user.click(button);
    expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeEnabled();
    await act(async () => finishProbe('disconnected'));
    expect(screen.getByRole('button', { name: 'Get a quote' })).toBeEnabled();
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(connect).toHaveBeenCalledOnce();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
  });

  it('keeps the trade draft and asks for a connection before requesting a quote', async () => {
    const api = venue();
    const wallet = connection();
    const user = show(api.client, wallet.wallet, <SwapDesk onGoToOnboarding={vi.fn()} />);
    const amount = await screen.findByLabelText('Amount in (BTC)');
    await user.type(amount, '0.05');
    expect(screen.queryByRole('button', { name: 'Get a quote' })).not.toBeInTheDocument();
    expect(wallet.connect).not.toHaveBeenCalled();
    await user.click(await connectButton('Connect wallet to request a quote'));

    const quote = await screen.findByRole('button', { name: 'Get a quote' });
    expect(amount).toHaveValue('0.05');
    expect(wallet.connect).toHaveBeenCalledOnce();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(api.submitSwap).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();

    await user.click(quote);
    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeEnabled();
    expect(api.quoteSwap).toHaveBeenCalledOnce();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
  });

  it('requires a new connection if the wallet disconnects while a swap quote is being reviewed', async () => {
    const api = venue();
    const wallet = connection(true);
    const user = show(api.client, wallet.wallet, <SwapDesk onGoToOnboarding={vi.fn()} />);
    await user.type(await screen.findByLabelText('Amount in (BTC)'), '0.05');
    await user.click(await screen.findByRole('button', { name: 'Get a quote' }));
    await screen.findByRole('button', { name: 'Request swap' });
    wallet.disconnect();
    await user.click(await connectButton('Connect wallet to request a swap'));

    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeEnabled();
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(api.quoteSwap).toHaveBeenCalledOnce();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(api.submitSwap).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
  });

  it('reconnects before continuing the same prepared swap without requesting another quote', async () => {
    const api = venue();
    const wallet = connection();
    const prepared = swap({ status: 'PREPARED', submittedAt: null });
    api.client.activity = async () => ({ items: [{ type: 'swap', request: prepared }], nextCursor: null });
    api.client.swaps.get = vi.fn(async () => prepared);
    api.prepareSwap.mockResolvedValue(PREPARATION);
    api.submitSwap.mockResolvedValue(swap());
    wallet.signTransaction.mockResolvedValue({ signature: 'signed-existing-swap', fingerprint: FINGERPRINT });
    const user = show(api.client, wallet.wallet, <SwapDesk onGoToOnboarding={vi.fn()} />);
    const pending = (await screen.findByRole('heading', { name: 'Awaiting your signature' })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;
    expect(pending).toHaveTextContent('0.05 BTC for at least 2,926.470588 USDC');
    expect(within(pending).queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    const connect = await within(pending).findByRole('button', {
      name: `Connect wallet to continue the swap in ${POOL.name}`,
    });
    await waitFor(() => expect(connect).toBeEnabled());
    await user.click(connect);
    const resume = await within(pending).findByRole('button', { name: 'Continue' });
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(api.submitSwap).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
    await user.click(resume);
    await waitFor(() =>
      expect(api.submitSwap).toHaveBeenCalledExactlyOnceWith({
        preparationId: PREPARATION.preparationId,
        signature: 'signed-existing-swap',
      }),
    );
    expect(api.prepareSwap).toHaveBeenCalledExactlyOnceWith({
      quoteId: prepared.quoteId,
      minOut: prepared.minOut,
      settlementDeadline: prepared.settlementDeadline,
    });
    expect(wallet.signTransaction).toHaveBeenCalledOnce();
    expect(api.quoteSwap).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'deposit', amount: 'Deposit BTC', value: '0.04', review: 'Review deposit' },
    { kind: 'withdrawal', amount: 'LP to remove', value: '100', review: 'Review withdrawal' },
  ] as const)(
    'guards a restored $kind form before quoting without discarding its amount',
    async ({ kind, amount, value, review }) => {
      const api = venue({ withPosition: true });
      const wallet = connection();
      const user = show(
        api.client,
        wallet.wallet,
        <LiquidityDesk initialPoolId={POOL_ID} initialManage onGoToOnboarding={vi.fn()} />,
      );
      if (kind === 'withdrawal') await user.click(await screen.findByRole('tab', { name: 'Remove liquidity' }));
      const input = await screen.findByLabelText(amount);
      await user.type(input, value);
      if (kind === 'deposit') expect(screen.getByLabelText('Deposit USDC')).toHaveValue('2400');
      expect(screen.queryByRole('button', { name: review })).not.toBeInTheDocument();
      expect(wallet.connect).not.toHaveBeenCalled();
      await user.click(await connectButton(`Connect wallet to review a ${kind}`));

      const action = await screen.findByRole('button', { name: review });
      expect(input).toHaveValue(value);
      expect(api.quoteDeposit).not.toHaveBeenCalled();
      expect(api.quoteWithdrawal).not.toHaveBeenCalled();
      expect(api.prepareDeposit).not.toHaveBeenCalled();
      expect(api.prepareWithdrawal).not.toHaveBeenCalled();
      expect(api.submitDeposit).not.toHaveBeenCalled();
      expect(api.submitWithdrawal).not.toHaveBeenCalled();
      expect(wallet.signTransaction).not.toHaveBeenCalled();
      await user.click(action);
      expect(
        await screen.findByRole('button', { name: kind === 'deposit' ? 'Request deposit' : 'Request withdrawal' }),
      ).toBeEnabled();
      expect(kind === 'deposit' ? api.quoteDeposit : api.quoteWithdrawal).toHaveBeenCalledOnce();
      expect(api.prepareDeposit).not.toHaveBeenCalled();
      expect(api.prepareWithdrawal).not.toHaveBeenCalled();
      expect(wallet.signTransaction).not.toHaveBeenCalled();
    },
  );

  it('shares one connection across pool actions and positions while keeping the account data readable', async () => {
    const api = venue({ withPosition: true });
    const wallet = connection();
    const trade = vi.fn();
    const create = vi.fn();
    const user = show(
      api.client,
      wallet.wallet,
      <>
        <TraderPoolPage
          poolId={POOL_ID}
          onBack={vi.fn()}
          onSwap={trade}
          onLiquidity={create}
          onGoToOnboarding={vi.fn()}
        />
        <LiquidityDesk onGoToOnboarding={vi.fn()} />
      </>,
    );
    const access = await screen.findByRole('complementary', { name: 'Pool access' });
    expect(await screen.findByText('Position composition')).toBeVisible();
    expect(screen.getByText('BTC reserve')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create position' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Manage position · ${POOL.name}` })).toBeEnabled();
    await user.click(
      await within(access).findByRole('button', {
        name: `Connect wallet to trade or create a position in ${POOL.name}`,
      }),
    );

    expect(await within(access).findByRole('button', { name: 'Trade' })).toBeEnabled();
    expect(screen.getByRole('button', { name: `Manage position · ${POOL.name}` })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Connect wallet/ })).not.toBeInTheDocument();
    expect(wallet.connect).toHaveBeenCalledOnce();
    expect(wallet.status).toHaveBeenCalledTimes(2);
    expect(trade).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.quoteDeposit).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    await user.click(screen.getByRole('tab', { name: 'Deposits' }));
    const history = (await screen.findByRole('heading', { name: 'Your deposits' })).closest('[data-slot="card"]');
    expect(history).toHaveTextContent('Settled');
  });

  it('keeps Connect wallet and a concise failure when Flask is absent without starting a trade', async () => {
    const api = venue();
    const connect = vi.fn<CantonWallet['connect']>(async () => {
      throw new WalletError('missing', 'MetaMask Flask is required.');
    });
    const wallet = testWallet({ status: async () => 'missing', connect });
    const user = show(api.client, wallet, <SwapDesk onGoToOnboarding={vi.fn()} />);
    await user.type(await screen.findByLabelText('Amount in (BTC)'), '0.05');
    await user.click(await connectButton('Connect wallet to request a quote'));

    expect(await screen.findByText('MetaMask Flask is required.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect wallet to request a quote' })).toBeEnabled();
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(screen.queryByRole('button', { name: 'Get a quote' })).not.toBeInTheDocument();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
    expect(api.submitSwap).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });

  it('keeps a compact account pool connection error inside its own row with the pool status visible', async () => {
    const api = venue();
    const secondPool = { ...POOL_SUMMARY, poolId: 'another-pool', name: 'ETH / USDC' };
    const trade = vi.fn();
    const user = show(
      api.client,
      null,
      <PoolAccess pools={[POOL_SUMMARY, secondPool]} accessUnavailable={false} onTrade={trade} />,
    );
    const button = await connectButton(`Connect wallet to trade ${POOL.name}`);
    const row = button.closest('li')!;
    const other = screen.getByRole('button', { name: `Connect wallet to trade ${secondPool.name}` }).closest('li')!;
    expect(button).toHaveAttribute('data-size', 'sm');
    expect(within(row).getByText(POOL.name)).toBeVisible();
    expect(within(row).getByText('Active')).toBeVisible();
    await user.click(button);
    const error = await within(row).findByText('MetaMask Flask is required.');
    expect(error).toBeVisible();
    expect(button).toHaveAccessibleDescription('MetaMask Flask is required.');
    expect(error.closest('li')).toBe(row);
    expect(within(other).queryByText('MetaMask Flask is required.')).not.toBeInTheDocument();
    expect(within(row).getByText(POOL.name)).toBeVisible();
    expect(within(row).getByText('Active')).toBeVisible();
    expect(trade).not.toHaveBeenCalled();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.prepareSwap).not.toHaveBeenCalled();
  });

  it('shows existing positions and activity with no wallet configured', async () => {
    const api = venue({ withPosition: true });
    const user = show(
      api.client,
      null,
      <LiquidityDesk restoreRequests initialActivity="deposits" onGoToOnboarding={vi.fn()} />,
    );
    const history = (await screen.findByRole('heading', { name: 'Your deposits' })).closest('[data-slot="card"]');
    expect(history).toHaveTextContent('Settled');
    await user.click(await connectButton('Connect wallet to create a position'));
    expect(await screen.findByText('MetaMask Flask is required.')).toBeVisible();
    expect(history).toBeVisible();
    await user.click(screen.getByRole('tab', { name: 'Positions' }));
    expect(await screen.findByText('Position composition')).toBeVisible();
    expect(screen.getByText('LP available')).toBeVisible();
    const manage = screen.getByRole('button', { name: `Manage position · ${POOL.name}` });
    expect(manage).toBeEnabled();
    await user.click(manage);
    expect(await screen.findByLabelText('Deposit BTC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect wallet to review a deposit' })).toBeEnabled();
    expect(api.quoteSwap).not.toHaveBeenCalled();
    expect(api.quoteDeposit).not.toHaveBeenCalled();
    expect(api.quoteWithdrawal).not.toHaveBeenCalled();
    expect(api.prepareDeposit).not.toHaveBeenCalled();
    expect(api.prepareWithdrawal).not.toHaveBeenCalled();
  });

  it('keeps a reclaimable swap readable while requiring connection before reclaiming', async () => {
    const api = venue();
    const wallet = connection();
    const prepareCancellation = vi.fn();
    api.client.swaps.prepareCancellation = prepareCancellation;
    const request = swap({ status: 'EXPIRED', canWithdraw: true });
    const signer = { sign: vi.fn() };
    const user = show(
      api.client,
      wallet.wallet,
      <SwapActivity
        activity={{ data: { items: [request], nextCursor: null }, loading: false, error: undefined, reload: vi.fn() }}
        balances={BALANCES.balances}
        signer={signer}
        openPoolIds={[POOL_ID]}
        recovering={undefined}
        olderCursor={undefined}
        canShowNewer={false}
        onShowOlder={vi.fn()}
        onShowNewer={vi.fn()}
        onReclaimed={vi.fn()}
      />,
    );
    expect(await screen.findByRole('table', { name: 'Your swaps' })).toHaveTextContent('Deadline elapsed');
    expect(screen.getByRole('button', { name: `Details for swap ${request.swapId}` })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();
    await user.click(await connectButton(`Connect wallet to reclaim the swap in ${POOL.name}`));
    expect(await screen.findByRole('button', { name: 'Reclaim' })).toBeEnabled();
    expect(prepareCancellation).not.toHaveBeenCalled();
    expect(signer.sign).not.toHaveBeenCalled();
    expect(api.quoteSwap).not.toHaveBeenCalled();
  });

  it('keeps locked holdings readable and offers Connect wallet before their reclaim action', async () => {
    const api = venue();
    const prepareCancellation = vi.fn();
    api.client.swaps.prepareCancellation = prepareCancellation;
    api.client.activity = async () => ({
      items: [{ type: 'swap', request: swap({ status: 'EXPIRED', canWithdraw: true }) }],
      nextCursor: null,
    });
    api.client.tokens.balances = async () => ({
      ...BALANCES,
      balances: [{ ...BALANCES.balances[0]!, available: '0.05', locked: '0.05' }, ...BALANCES.balances.slice(1)],
    });
    const signer = { sign: vi.fn() };
    const user = show(api.client, null, <Holdings signer={signer} openPoolIds={[POOL_ID]} onOpenActivity={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: '0.05 locked. Show what locks BTC' }));
    const dialog = await screen.findByRole('dialog', { name: 'Locked BTC' });
    expect(await within(dialog).findByText('Deadline elapsed')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Open in activity' })).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();
    await user.click(
      await within(dialog).findByRole('button', { name: `Connect wallet to reclaim the swap in ${POOL.name}` }),
    );
    expect(await within(dialog).findByText('MetaMask Flask is required.')).toBeVisible();
    expect(prepareCancellation).not.toHaveBeenCalled();
    expect(signer.sign).not.toHaveBeenCalled();
  });

  it('keeps recoverable liquidity history readable before connecting the wallet', async () => {
    const api = venue({ withPosition: true });
    const wallet = connection();
    const prepareCancellation = vi.fn();
    api.client.lp.prepareDepositCancellation = prepareCancellation;
    api.client.lp.deposits = async () => ({
      items: [deposit({ status: 'EXPIRED', canRecover: true })],
      nextCursor: null,
    });
    const user = show(
      api.client,
      wallet.wallet,
      <LiquidityDesk restoreRequests initialActivity="deposits" onGoToOnboarding={vi.fn()} />,
    );
    const history = (await screen.findByRole('heading', { name: 'Your deposits' })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;
    expect(history).toHaveTextContent('Deadline elapsed');
    expect(within(history).getByText('Offered')).toBeVisible();
    expect(within(history).queryByRole('button', { name: 'Recover funds' })).not.toBeInTheDocument();
    const connect = await within(history).findByRole('button', {
      name: `Connect wallet to recover liquidity in ${POOL.name}`,
    });
    await waitFor(() => expect(connect).toBeEnabled());
    await user.click(connect);
    expect(await within(history).findByRole('button', { name: 'Recover funds' })).toBeEnabled();
    expect(prepareCancellation).not.toHaveBeenCalled();
    expect(wallet.signTransaction).not.toHaveBeenCalled();
    expect(api.quoteDeposit).not.toHaveBeenCalled();
  });

  it('retains pause guards after connecting without offering an executable action', async () => {
    const api = venue({ paused: true });
    const wallet = connection();
    const trade = vi.fn();
    const create = vi.fn();
    const user = show(
      api.client,
      wallet.wallet,
      <TraderPoolPage
        poolId={POOL_ID}
        onBack={vi.fn()}
        onSwap={trade}
        onLiquidity={create}
        onGoToOnboarding={vi.fn()}
      />,
    );
    await user.click(await connectButton(`Connect wallet to trade or create a position in ${POOL.name}`));
    expect(await screen.findByRole('button', { name: 'Trade' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create position' })).toBeDisabled();
    expect(trade).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('signing within a preparation deadline', () => {
  const NOW = Date.parse('2026-10-10T12:00:00Z');
  const CONTEXT = { operation: 'Swap', tokenSymbol: 'BTC', amount: '0.05' };

  function signer(wallet: CantonWallet) {
    const client = testClient({});
    return renderHook(({ wallet: currentWallet, party }) => useWalletSigner(currentWallet, party), {
      initialProps: { wallet, party: onboarded().party },
      wrapper: ({ children }) => (
        <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
          {children}
        </DexProvider>
      ),
    });
  }

  it.each(['2026-10-10T11:59:59Z', '2026-10-10T12:00:00Z'])(
    'asks for no connection or signature after deadline %s',
    async (expiresAt) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
      const connect = vi.fn<CantonWallet['connect']>(async () => {});
      const signTransaction = vi.fn<CantonWallet['signTransaction']>();
      const hook = signer(testWallet({ connect, signTransaction }));
      try {
        await expect(hook.result.current.sign({ ...PREPARATION, expiresAt }, CONTEXT)).rejects.toMatchObject({
          kind: 'response',
          message: 'The signing window has closed. Try again.',
        });
        expect(connect).not.toHaveBeenCalled();
        expect(signTransaction).not.toHaveBeenCalled();
      } finally {
        hook.unmount();
        clock.mockRestore();
      }
    },
  );

  it('rejects an invalid preparation deadline before asking the wallet', async () => {
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const hook = signer(testWallet({ connect, signTransaction }));
    await expect(hook.result.current.sign({ ...PREPARATION, expiresAt: 'not-a-date' }, CONTEXT)).rejects.toMatchObject({
      kind: 'response',
      message: 'The venue sent an invalid signing deadline.',
    });
    expect(connect).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('does not sign when the preparation expires during a deferred connection', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    let finishConnect!: () => void;
    const connection = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    const connect = vi.fn<CantonWallet['connect']>(() => connection);
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const hook = signer(testWallet({ connect, signTransaction }));
    try {
      const pending = hook.result.current.sign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT);
      const rejected = expect(pending).rejects.toMatchObject({
        kind: 'response',
        message: 'The signing window has closed. Try again.',
      });
      expect(connect).toHaveBeenCalledOnce();
      clock.mockReturnValue(NOW + 1_000);
      await act(async () => finishConnect());
      await rejected;
      expect(signTransaction).not.toHaveBeenCalled();

      clock.mockReturnValue(NOW);
      connect.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishConnect = resolve;
          }),
      );
      const oldSign = hook.result.current.sign;
      const stale = oldSign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT);
      const changed = expect(stale).rejects.toMatchObject({ kind: 'rejected' });
      hook.rerender({ wallet: testWallet(), party: onboarded().party });
      await act(async () => finishConnect());
      await changed;
      expect(signTransaction).not.toHaveBeenCalled();
      await expect(oldSign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT)).rejects.toMatchObject({
        kind: 'rejected',
      });
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      hook.unmount();
      clock.mockRestore();
    }
  });

  it('returns a signature only while its preparation is still unexpired', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: 'deadline-valid-signature',
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const hook = signer(testWallet({ connect, signTransaction }));
    try {
      await expect(
        hook.result.current.sign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT),
      ).resolves.toBe('deadline-valid-signature');
      expect(connect).toHaveBeenCalledOnce();
      expect(signTransaction).toHaveBeenCalledExactlyOnceWith(PREPARATION.preparedTransactionHash, 0, {
        ...CONTEXT,
        recipient: undefined,
        sender: undefined,
      });

      signTransaction.mockImplementationOnce(async () => {
        clock.mockReturnValue(NOW + 1_000);
        return { signature: 'late-signature', fingerprint: PREPARATION.publicKeyFingerprint };
      });
      await expect(
        hook.result.current.sign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT),
      ).rejects.toMatchObject({
        kind: 'response',
        message: 'The signing window has closed. Try again.',
      });

      clock.mockReturnValue(NOW);
      let finishSignature!: (value: { signature: string; fingerprint: string }) => void;
      signTransaction.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSignature = resolve;
          }),
      );
      const pending = hook.result.current.sign({ ...PREPARATION, expiresAt: '2026-10-10T12:00:01Z' }, CONTEXT);
      const changed = expect(pending).rejects.toMatchObject({ kind: 'rejected' });
      await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(3));
      hook.rerender({ wallet: testWallet(), party: onboarded().party });
      await act(async () =>
        finishSignature({ signature: 'old-wallet-signature', fingerprint: PREPARATION.publicKeyFingerprint }),
      );
      await changed;
    } finally {
      hook.unmount();
      clock.mockRestore();
    }
  });
});
