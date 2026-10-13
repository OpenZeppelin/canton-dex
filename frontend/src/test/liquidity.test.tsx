import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, KeycloakRuntime, type Session } from '../app/runtime';
import type { AuthAdapter, AuthState } from '../auth/types';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { LiquidityHistory } from '../features/liquidity/LiquidityHistory';
import { KeyIndexPage } from '../features/wallet/KeyIndexPage';
import { accessStep } from '../lib/api/ledger-steps';
import type { DexClient } from '../lib/api/port';
import { DomainError, type DepositRequest, type FaucetResult, type LpPositions } from '../lib/api/types';
import { WalletError, type CantonWallet } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import { goTo } from './flows';
import { testWallet } from './wallets';
import {
  ACCESS_REFUSED,
  BALANCES,
  BTC,
  deposit,
  DEPOSIT_PREPARATION,
  DEPOSIT_QUOTE,
  EMPTY_POOL,
  FAUCET_AVAILABLE,
  FINGERPRINT,
  LP,
  onboarded,
  PAUSE_REFUSED,
  PAUSED_AT,
  position,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARED_HASH,
  TRADER,
  USDC,
  withdrawal,
  WITHDRAWAL_PREPARATION,
  WITHDRAWAL_QUOTE,
  withoutAccess,
} from './venue-fixtures';
// Lifecycle scenarios use a short passive cadence. polling.test.ts and
// settlement-polling.test.tsx verify production timing with fake clocks.
vi.mock('../app/polling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/polling')>();
  return {
    ...actual,
    BACKGROUND_POLL_MS: actual.PENDING_OPERATION_POLL_MS,
    pollingInterval: () => actual.PENDING_OPERATION_POLL_MS,
  };
});

const SIGNATURE = 'MEQCIBEiM0RVZneImaq7zN3u/wACIDNEVWZ3iJmqu8zd7v8AESIz';
const CLAIMED: FaucetResult = {
  ...FAUCET_AVAILABLE,
  status: 'COMPLETED',
  updateId: null,
  errorCode: null,
  error: null,
};
const NO_HISTORY = () => Promise.resolve({ items: [], nextCursor: null });

type Parts = Parameters<typeof testClient>[0];

function liquidityClient(parts: Parts = {}): DexClient {
  return testClient({
    me: () => Promise.resolve(TRADER),
    ...parts,
    onboarding: {
      mine: () => Promise.resolve(onboarded()),
      ...parts.onboarding,
    },
    pools: {
      access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: true, request: null }]),
      list: () => Promise.resolve([POOL_SUMMARY]),
      get: () => Promise.resolve(EMPTY_POOL),
      ...parts.pools,
    },
    tokens: {
      balances: () => Promise.resolve(BALANCES),
      faucetStatus: () => Promise.resolve(CLAIMED),
      ...parts.tokens,
    },
    lp: {
      positions: () => Promise.resolve({ items: [], asOfOffset: 4821 }),
      deposits: NO_HISTORY,
      withdrawals: NO_HISTORY,
      ...parts.lp,
    },
  });
}

function signingWallet(overrides: Partial<CantonWallet> = {}): CantonWallet {
  return testWallet({
    connect: () => Promise.resolve(),
    signTransaction: () => Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    ...overrides,
  });
}

function desk(parts: Parts = {}, wallet: CantonWallet = signingWallet(), beside?: ReactNode) {
  const session: Session = {
    mode: 'keycloak',
    current: TRADER,
    loading: false,
  };
  const client = liquidityClient(parts);
  let generation = 0;
  const content = () => (
    <DexProvider client={client} session={session} wallet={wallet}>
      {beside}
      <LiquidityDesk key={generation} onGoToOnboarding={() => {}} />
    </DexProvider>
  );
  const view = render(content());
  return Object.assign(userEvent.setup(), {
    remountDesk() {
      generation++;
      view.rerender(content());
    },
  });
}

/** One card's own section, so a label outside it never satisfies a query. */
async function card(title: string): Promise<HTMLElement> {
  if (title === 'Your deposits' || title === 'Your withdrawals') {
    const user = userEvent.setup();
    if (screen.queryByRole('navigation', { name: 'Breadcrumb' })) await backPositions(user);
    if (screen.queryByRole('dialog')) {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    await user.click(await screen.findByRole('tab', { name: 'Activity' }));
    await user.click(
      await screen.findByRole('tab', {
        name: title === 'Your deposits' ? 'Deposits' : 'Withdrawals',
      }),
    );
  }
  const heading = await screen.findByRole('heading', { name: title });
  return heading.closest<HTMLElement>('[data-slot="card"]')!;
}

async function openManage(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByRole('navigation', { name: 'Breadcrumb' })) {
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
  }
  const choice = screen.queryByRole('button', {
    name: `Choose pool · ${POOL.name}`,
  });
  if (choice) await user.click(choice);
  const add = screen.queryByRole('tab', { name: 'Add liquidity' });
  if (add) await user.click(add);
}

async function backPositions(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('button', { name: 'Positions' }),
  );
}

async function openDeposit(user: ReturnType<typeof userEvent.setup>) {
  await openManage(user);
  const edit = screen.queryByRole('button', { name: 'Edit amounts' });
  const next = screen.queryByRole('button', { name: 'New deposit' });
  if (edit || next) await user.click((edit ?? next)!);
}

async function openWithdrawal(user: ReturnType<typeof userEvent.setup>, poolName = POOL.name) {
  await user.click(
    await screen.findByRole('button', {
      name: `Manage position · ${poolName}`,
    }),
  );
  await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
}

async function quoteDeposit(user: ReturnType<typeof userEvent.setup>) {
  await openDeposit(user);
  await user.type(await screen.findByLabelText('Deposit BTC'), '0.05');
  await user.click(screen.getByRole('button', { name: 'Review deposit' }));
}

describe('where liquidity lives', () => {
  it('focuses page headings after navigation without stealing focus on refresh', async () => {
    const user = desk({ lp: { positions: () => Promise.resolve({ items: [position()], asOfOffset: 1 }) } });
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    expect(screen.getByRole('heading', { name: 'Create position', level: 1 })).toHaveFocus();
    await user.click(await screen.findByRole('button', { name: `Choose pool · ${POOL.name}` }));
    expect(screen.getByRole('heading', { name: 'Set your position', level: 1 })).toHaveFocus();
    const amount = await screen.findByLabelText('Deposit BTC');
    await user.type(amount, '0.04');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(amount).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Change pool' }));
    expect(screen.getByRole('heading', { name: 'Create position', level: 1 })).toHaveFocus();
    await backPositions(user);
    expect(screen.getByRole('heading', { name: 'Positions', level: 1 })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: `Manage position · ${POOL.name}` }));
    expect(screen.getByRole('heading', { name: 'Set your position', level: 1 })).toHaveFocus();
  });

  it('preserves each review and the signed deposit when switching liquidity actions', async () => {
    const submit = vi.fn(() => Promise.resolve(deposit()));
    const get = vi.fn(() => Promise.resolve(deposit()));
    const user = desk({
      lp: {
        positions: () => Promise.resolve({ items: [position()], asOfOffset: 1 }),
        quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit: submit,
        getDeposit: get,
        quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
      },
    });
    await quoteDeposit(user);
    await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    await user.type(screen.getByLabelText('LP to remove'), '100');
    await user.click(screen.getByRole('button', { name: 'Review withdrawal' }));
    expect(await screen.findByRole('heading', { name: 'Review withdrawal' })).toHaveFocus();
    expect(
      screen.getByRole('list', { name: 'Remove liquidity progress' }).querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Review & sign');
    await user.click(screen.getByRole('tab', { name: 'Add liquidity' }));
    expect(screen.getByRole('heading', { name: 'Review deposit' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Request deposit' }));
    expect(await screen.findByRole('heading', { name: 'Track deposit' })).toHaveFocus();
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('deposit-0001', expect.objectContaining({ signal: expect.any(AbortSignal) })),
    );
    await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    expect(screen.getByRole('heading', { name: 'Review withdrawal' })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Add liquidity' }));
    expect(screen.getByRole('heading', { name: 'Track deposit' })).toBeInTheDocument();
    expect(
      screen.getByRole('list', { name: 'Add liquidity progress' }).querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Track');
    await user.click(screen.getByRole('button', { name: 'Request reference' }));
    expect(await screen.findByText('deposit-0001')).toBeVisible();
    expect(screen.getByRole('button', { name: 'View activity' })).toBeEnabled();
    expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('uses one market card for the selected pool and keeps it selected during a quote', async () => {
    let finishQuote!: (quote: typeof DEPOSIT_QUOTE) => void;
    const secondId = 'pool-second';
    const second = { ...POOL_SUMMARY, poolId: secondId, name: 'Second pool' };
    let catalogue = [POOL_SUMMARY, second];
    const client = liquidityClient({
      pools: {
        list: () => Promise.resolve(catalogue),
        access: () =>
          Promise.resolve([POOL_ID, secondId].map((poolId) => ({ poolId, hasAccess: true, request: null }))),
        get: (poolId) =>
          Promise.resolve({ ...EMPTY_POOL, poolId, name: poolId === secondId ? second.name : POOL.name }),
      },
      lp: {
        positions: () => Promise.resolve({ items: [position()], asOfOffset: 1 }),
        quoteDeposit: () =>
          new Promise((resolve) => {
            finishQuote = resolve;
          }),
      },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={signingWallet()}>
        <LiquidityDesk
          initialPoolId={POOL_ID}
          initialManage
          onGoToOnboarding={() => {}}
          renderMarket={(pool, onChangePool, _busy, status) => (
            <section aria-label="Selected pool market" data-pool-id={pool.poolId}>
              <h2>Pool market</h2>
              <button onClick={onChangePool}>Change pool</button>
              {status}
            </section>
          )}
        />
      </DexProvider>,
    );
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: 'Pool market' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Selected pool' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Set your position', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Breadcrumb' })).toHaveTextContent('Set your position');
    expect(await screen.findByRole('tab', { name: 'Remove liquidity' })).toBeInTheDocument();
    const market = screen.getByRole('region', { name: 'Selected pool market' });
    const status = within(market).getByText('Pool status').closest('[role="status"]')!;
    expect(status).toHaveTextContent('Active');
    expect(screen.getAllByText('Pool status')).toHaveLength(1);
    expect(within(await card('Amounts')).queryByText('Pool status')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Deposit BTC'), '0.05');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    await user.click(screen.getByRole('button', { name: 'Change pool' }));
    expect(screen.queryByRole('heading', { name: 'Choose a pool' })).not.toBeInTheDocument();
    await act(async () => finishQuote(DEPOSIT_QUOTE));
    await screen.findByRole('heading', { name: 'Review deposit' });

    catalogue = [{ ...POOL_SUMMARY, paused: true, pausedAt: PAUSED_AT }, second];
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(status).toHaveTextContent('Paused since'));
    expect(status).toHaveTextContent('New deposits are on hold.');
    await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    expect(status).toHaveTextContent('New withdrawals are on hold.');
    expect(status).not.toHaveTextContent('New deposits are on hold.');
    expect(within(await card('Amounts')).queryByText('Pool status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review withdrawal' })).toBeDisabled();
    expect(screen.getAllByText('Pool status')).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Change pool' }));
    expect(await screen.findByRole('heading', { name: 'Choose a pool' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `Choose pool · ${second.name}` }));
    const nextMarket = await screen.findByRole('region', { name: 'Selected pool market' });
    expect(nextMarket).toHaveAttribute('data-pool-id', secondId);
    expect(within(nextMarket).getByText('Pool status').closest('[role="status"]')).toHaveTextContent('Active');
    expect(screen.getAllByText('Pool status')).toHaveLength(1);
    expect(within(await card('Amounts')).queryByText('Pool status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review deposit' })).toBeEnabled();
  });

  it('chooses a pool explicitly before loading its deposit form', async () => {
    const secondId = 'pool-second';
    const get = vi.fn((poolId: string) => Promise.resolve({ ...EMPTY_POOL, poolId, name: 'Second pool' }));
    const user = desk({
      pools: {
        list: () => Promise.resolve([POOL_SUMMARY, { ...POOL_SUMMARY, poolId: secondId, name: 'Second pool' }]),
        access: () =>
          Promise.resolve(
            [POOL_ID, secondId].map((poolId) => ({
              poolId,
              hasAccess: true,
              request: null,
            })),
          ),
        get,
      },
    });
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    expect(await screen.findByRole('heading', { name: 'Choose a pool' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText('Search pools'), 'Second');
    expect(screen.queryByRole('button', { name: `Choose pool · ${POOL.name}` })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Choose pool · Second pool' }));
    expect(await screen.findByLabelText('Deposit BTC')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(secondId, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.queryByRole('combobox', { name: 'Pool' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('list', { name: 'Add liquidity progress' }).querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Amounts');
    await backPositions(user);
    expect(await screen.findByRole('heading', { name: 'Positions', level: 1 })).toBeInTheDocument();
  });

  it('keeps a paused pool visible in the chooser without opening a new deposit', async () => {
    const get = vi.fn();
    const user = desk({
      pools: {
        list: () => Promise.resolve([{ ...POOL_SUMMARY, paused: true, pausedAt: PAUSED_AT }]),
        get,
      },
    });
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    expect(await screen.findByRole('button', { name: `Choose pool · ${POOL.name}` })).toBeDisabled();
    expect(screen.getByText('New deposits are on hold.')).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });

  it('prevents choosing a pool after its access refresh fails', async () => {
    const access = vi.fn().mockResolvedValue([{ poolId: POOL_ID, hasAccess: true, request: null }]);
    const get = vi.fn();
    const user = desk({ pools: { access, get } });
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    const choice = await screen.findByRole('button', {
      name: `Choose pool · ${POOL.name}`,
    });
    expect(choice).toBeEnabled();
    access.mockRejectedValue(new Error('Access service unavailable'));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await screen.findAllByText('Access service unavailable');
    expect(choice).toBeDisabled();
    await user.click(choice);
    expect(get).not.toHaveBeenCalled();
  });

  it('keeps an unsent draft when positions refresh while the deposit form is open', async () => {
    let positions: LpPositions = { items: [], asOfOffset: 1 };
    let balances = BALANCES;
    const user = desk({
      tokens: { balances: () => Promise.resolve(balances) },
      lp: { positions: () => Promise.resolve(positions) },
    });
    await openDeposit(user);
    await user.type(await screen.findByLabelText('Deposit BTC'), '0.04');
    vi.useFakeTimers();
    try {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      positions = { items: [position()], asOfOffset: 2 };
      balances = {
        ...BALANCES,
        balances: BALANCES.balances.map((balance) =>
          balance.instrument.id === BTC.id ? { ...balance, available: '0.02', total: '0.02' } : balance,
        ),
      };
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole('tab', { name: 'Remove liquidity' })).toBeInTheDocument();
      expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.04');
      expect(screen.getByText('0.02 BTC available')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it('is a section of its own for a signed-in trader', async () => {
    const session = keycloakSession(TRADER);
    render(
      <DexProvider client={liquidityClient({ swaps: { activity: NO_HISTORY } })} session={session}>
        <App />
      </DexProvider>,
    );
    const user = userEvent.setup();

    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    await user.click(within(nav).getByRole('button', { name: 'Positions' }));
    expect(await screen.findByRole('heading', { name: 'Positions', level: 1 })).toBeInTheDocument();
  });

  it('signs with the key index chosen at registration, until another principal signs in', async () => {
    let publish: ((state: AuthState) => void) | undefined;
    const signedIn = (subject: string): AuthState => ({
      status: 'authenticated',
      principal: {
        issuer: 'http://localhost:18082/realms/Dex',
        subject,
        username: subject,
      },
      error: null,
    });
    const auth: AuthAdapter = {
      start: async (onChange) => {
        publish = onChange;
        onChange(signedIn('alice'));
      },
      login: async () => {},
      register: async () => {},
      logout: async () => {},
      accessToken: async () => 'stub-token',
    };
    // Approved with no party yet, so onboarding offers the wallet registration.
    let onboarding = onboarded({
      status: 'AWAITING_PARTY',
      party: null,
      ledgerSteps: [],
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    render(
      <KeycloakRuntime
        auth={auth}
        client={liquidityClient({
          onboarding: { mine: () => Promise.resolve(onboarding) },
          lp: {
            quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
            prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
            submitDeposit: () => Promise.resolve(deposit({ status: 'SUBMITTING' })),
          },
        })}
        wallet={signingWallet({ signTransaction })}
      >
        <App />
      </KeycloakRuntime>,
    );
    const user = userEvent.setup();

    await goTo(user, 'Onboarding');
    await user.click(await screen.findByRole('button', { name: 'Key details' }));
    const index = await screen.findByLabelText('Canton key index');
    await user.clear(index);
    await user.type(index, '3');

    // The party registered at index 3 is confirmed; that index signs from here on.
    onboarding = onboarded();
    await goTo(user, 'Positions');
    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));
    await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    expect(signTransaction.mock.calls[0]?.[1]).toBe(3);

    // Another principal is another reader, whose wallet starts at the first key.
    await screen.findByText('Submitting');
    await backPositions(user);
    await act(async () => publish!(signedIn('bob')));
    await screen.findByRole('heading', { name: 'Positions', level: 1 });
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).not.toBeInTheDocument();
    await goTo(user, 'Canton key index');
    expect(await screen.findByLabelText('Canton key index')).toHaveValue(0);
  });
});

describe('a first deposit', () => {
  it('fills the paired token from live reserves and lets the trader edit either amount', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({
      pools: { get: () => Promise.resolve({ ...POOL, settings: { ...POOL.settings, quoteReserve: '320000' } }) },
      lp: { quoteDeposit: quoteDepositCall },
    });
    await openDeposit(user);
    const base = await screen.findByLabelText('Deposit BTC');
    const quote = screen.getByLabelText('Deposit USDC');
    await user.type(base, '0.04');
    expect(base).toHaveValue('0.04');
    expect(quote).toHaveValue('2560');
    expect(screen.getByText(/1 BTC = 64,000/)).toBeInTheDocument();
    await user.clear(quote);
    await user.type(quote, '1280');
    expect(base).toHaveValue('0.02');
    expect(quote).toHaveValue('1280');
    expect(quote).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).toHaveBeenCalledExactlyOnceWith({
      poolId: POOL_ID,
      maxBaseAmount: '0.02',
      maxQuoteAmount: '1280',
      slippageBps: 50,
    });
  });

  it('clears the paired amount when the edited token is empty or invalid', async () => {
    const quoteDepositCall = vi.fn();
    const user = desk({ lp: { quoteDeposit: quoteDepositCall } });
    await openDeposit(user);
    const base = await screen.findByLabelText('Deposit BTC');
    const quote = screen.getByLabelText('Deposit USDC');
    await user.type(base, '0.05');
    expect(quote).toHaveValue('3000');
    await user.clear(base);
    expect(quote).toHaveValue('');
    await user.type(base, '1,000');
    expect(base).toHaveValue('1,000');
    expect(quote).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).not.toHaveBeenCalled();
  });

  it('recalculates the paired amount when the selected pool reserves refresh', async () => {
    let pool = POOL;
    const get = vi.fn(() => Promise.resolve(pool));
    const user = desk({ pools: { get } });
    await openDeposit(user);
    const base = await screen.findByLabelText('Deposit BTC');
    await user.type(base, '0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    pool = { ...POOL, settings: { ...POOL.settings, quoteReserve: '320000' } };
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3200'));
    expect(base).toHaveValue('0.05');
    expect(base).toHaveFocus();
  });

  it.each(['Max BTC', 'Max USDC'])('limits %s to the smaller paired balance', async (button) => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({
      tokens: {
        balances: () =>
          Promise.resolve({
            ...BALANCES,
            balances: BALANCES.balances.map((balance) =>
              balance.symbol === 'USDC' ? { ...balance, available: '1200', total: '1200' } : balance,
            ),
          }),
      },
      lp: { quoteDeposit: quoteDepositCall },
    });
    await openDeposit(user);
    await user.click(await screen.findByRole('button', { name: button }));
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.02');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('1200');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).toHaveBeenCalledExactlyOnceWith({
      poolId: POOL_ID,
      maxBaseAmount: '0.02',
      maxQuoteAmount: '1200',
      slippageBps: 50,
    });
  });

  it('requires enough of the auto-filled token before requesting a deposit quote', async () => {
    const quoteDepositCall = vi.fn();
    const user = desk({
      tokens: {
        balances: () =>
          Promise.resolve({
            ...BALANCES,
            balances: BALANCES.balances.map((balance) =>
              balance.symbol === 'USDC' ? { ...balance, available: '1200', total: '1200' } : balance,
            ),
          }),
      },
      lp: { quoteDeposit: quoteDepositCall },
    });
    await openDeposit(user);
    await user.type(await screen.findByLabelText('Deposit BTC'), '0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(screen.getByLabelText('Deposit USDC')).toHaveAttribute('aria-invalid', 'true');
    expect(quoteDepositCall).not.toHaveBeenCalled();
  });

  it('preserves the affordable anchor when the opposite token maximum must fall back', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({
      pools: {
        get: () =>
          Promise.resolve({
            ...POOL,
            settings: { ...POOL.settings, baseReserve: '2', quoteReserve: '7', lpTokenSupply: '3' },
          }),
      },
      tokens: {
        balances: () =>
          Promise.resolve({
            ...BALANCES,
            balances: BALANCES.balances.map((balance, index) => ({
              ...balance,
              decimals: 0,
              available: index === 0 ? '1' : '4',
              total: index === 0 ? '1' : '4',
            })),
          }),
      },
      lp: { quoteDeposit: quoteDepositCall },
    });
    await openDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Max USDC' }));
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('1');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('4');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).toHaveBeenCalledExactlyOnceWith({
      poolId: POOL_ID,
      maxBaseAmount: '1',
      maxQuoteAmount: '4',
      slippageBps: 50,
    });
  });

  it('describes each token precision before entering an amount', async () => {
    const user = desk();
    await openDeposit(user);
    expect(screen.getByLabelText('Deposit BTC')).toHaveAccessibleDescription(/Up to 8 decimal places/);
    expect(screen.getByLabelText('Deposit USDC')).toHaveAccessibleDescription(/Up to 6 decimal places/);
    expect(screen.getByLabelText('Deposit BTC')).not.toHaveAttribute('aria-invalid');
  });

  it('limits either maximum to the balance of both tokens and retires an earlier quote', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const available = ['0.00000001', '123456789012345.123456'];
    const user = desk({
      tokens: {
        balances: () =>
          Promise.resolve({
            ...BALANCES,
            balances: BALANCES.balances.map((balance, index) => ({
              ...balance,
              available: available[index]!,
              total: available[index]!,
            })),
          }),
      },
      lp: { quoteDeposit: quoteDepositCall },
    });

    await openDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Max BTC' }));
    await user.click(screen.getByRole('button', { name: 'Max USDC' }));
    expect(screen.getByText(`${available[0]} BTC available`)).toBeInTheDocument();
    expect(screen.getByText('123,456,789,012,345.123456 USDC available')).toBeInTheDocument();
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue(available[0]);
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('0.0006');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).toHaveBeenCalledWith(
      expect.objectContaining({
        maxBaseAmount: available[0],
        maxQuoteAmount: '0.0006',
      }),
    );
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();

    await openDeposit(user);
    await user.click(screen.getByRole('button', { name: 'Max BTC' }));
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
  });

  it('locks both maximum controls while a quote is pending', async () => {
    let finish!: (quote: typeof DEPOSIT_QUOTE) => void;
    const user = desk({
      lp: {
        quoteDeposit: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
    });
    await quoteDeposit(user);
    expect(screen.getByRole('button', { name: 'Max BTC' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Max USDC' })).toBeDisabled();
    await act(async () => finish(DEPOSIT_QUOTE));
    await openDeposit(user);
    expect(screen.getByRole('button', { name: 'Max BTC' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Max USDC' })).toBeEnabled();
  });

  it('keeps grouping commas invalid in deposit amounts', async () => {
    const quoteDepositCall = vi.fn();
    const user = desk({ lp: { quoteDeposit: quoteDepositCall } });
    await openDeposit(user);
    await user.type(await screen.findByLabelText('Deposit BTC'), '0.05');
    await user.clear(screen.getByLabelText('Deposit USDC'));
    await user.type(screen.getByLabelText('Deposit USDC'), '1,000');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('1,000');
    expect(screen.getByLabelText('Deposit USDC')).toHaveAccessibleDescription(/omit commas/);
    expect(quoteDepositCall).not.toHaveBeenCalled();
  });

  it('keeps the review focused on token amounts and the venue’s own pool-token estimate', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({ lp: { quoteDeposit: quoteDepositCall } });
    await openDeposit(user);

    expect(await screen.findByText(/1 BTC = 60,000/)).toBeInTheDocument();
    await quoteDeposit(user);

    expect(quoteDepositCall).toHaveBeenCalledWith({
      poolId: POOL_ID,
      maxBaseAmount: '0.05',
      maxQuoteAmount: '3000',
      slippageBps: 50,
    });
    expect(await screen.findByText('LP tokens')).toBeInTheDocument();
    expect(screen.queryByText('Expected deposit')).not.toBeInTheDocument();
    expect(screen.queryByText('Maximum deposit')).not.toBeInTheDocument();
    expect(screen.queryByText('Expected refund')).not.toBeInTheDocument();
    await user.click(screen.getByText('Deposit details'));
    const details = screen.getByText('Deposit details').closest('details')!;
    expect(within(details).queryByText('Deposit BTC')).not.toBeInTheDocument();
    expect(within(details).queryByText('Deposit USDC')).not.toBeInTheDocument();
    expect(screen.getByText('Locked in the pool permanently')).toBeInTheDocument();
    expect(screen.getByText('0.0000001 LP')).toBeInTheDocument();
    expect(screen.getByText('12.2474486745 LP')).toBeInTheDocument();
  });

  it.each([
    {
      quoteReserve: '0.0001',
      lpTokenSupply: '1',
      rate: '0.0000000001',
      lp: '0.00000005',
      minLp: '0.0000000497',
    },
    {
      quoteReserve: '0.5',
      lpTokenSupply: '10',
      rate: '0.0000005',
      lp: '0.0000005',
      minLp: '0.0000004975',
    },
  ])('keeps tiny positive rate $rate and LP estimate $lp accurate', async (amounts) => {
    const tinyQuote = {
      ...DEPOSIT_QUOTE,
      mode: 'PROPORTIONAL' as const,
      maxQuoteAmount: '0.000001',
      expectedQuoteAmount: '0.000001',
      expectedLpOut: amounts.lp,
      minLpOut: amounts.minLp,
      initialMinimumLp: null,
    };
    const user = desk({
      pools: {
        get: () =>
          Promise.resolve({
            ...POOL,
            settings: {
              ...POOL.settings,
              baseReserve: '1000000',
              quoteReserve: amounts.quoteReserve,
              lpTokenSupply: amounts.lpTokenSupply,
            },
          }),
      },
      lp: { quoteDeposit: () => Promise.resolve(tinyQuote) },
    });
    await openDeposit(user);
    expect(await screen.findByText(`1 BTC = ${amounts.rate} USDC`)).toBeVisible();
    await quoteDeposit(user);
    expect(await screen.findByText('LP tokens')).toBeVisible();
    expect(screen.getByText(`≈ ${amounts.lp} LP`)).toBeVisible();
    expect(screen.queryByText('≈ 0.00 LP')).not.toBeInTheDocument();
    expect(screen.queryByText('≈ 0.000001 LP')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Deposit amounts' })).toHaveTextContent('0.000001');
  });

  it('matches a changed pool ratio with a fresh quote before preparing the revised deposit', async () => {
    const shifted = {
      ...DEPOSIT_QUOTE,
      mode: 'PROPORTIONAL' as const,
      expectedQuoteAmount: '2700',
      expectedQuoteRefund: '300',
      initialMinimumLp: null,
    };
    const updated = {
      ...shifted,
      quoteId: 'quote-deposit-updated',
      maxQuoteAmount: '2700',
      expectedQuoteRefund: '0',
      minLpOut: '11.5321647352',
      minRatio: '53730',
      maxRatio: '54270',
      settlementDeadline: '2099-01-01T00:12:00Z',
    };
    let finish!: (quote: typeof updated) => void;
    const requote = new Promise<typeof updated>((resolve) => {
      finish = resolve;
    });
    const quoteDepositCall = vi.fn().mockResolvedValueOnce(shifted).mockReturnValueOnce(requote);
    const prepare = vi.fn(() =>
      Promise.resolve({
        ...DEPOSIT_PREPARATION,
        terms: {
          ...DEPOSIT_PREPARATION.terms,
          mode: updated.mode,
          maxQuoteAmount: updated.maxQuoteAmount,
          expectedQuoteAmount: updated.expectedQuoteAmount,
          expectedQuoteRefund: updated.expectedQuoteRefund,
          minLpOut: updated.minLpOut,
          minRatio: updated.minRatio,
          maxRatio: updated.maxRatio,
          settlementDeadline: updated.settlementDeadline,
        },
      }),
    );
    const user = desk({
      lp: {
        quoteDeposit: quoteDepositCall,
        prepareDeposit: prepare,
        submitDeposit: () => Promise.resolve(deposit()),
        getDeposit: () => Promise.resolve(deposit()),
      },
    });
    await quoteDeposit(user);
    expect(
      await screen.findByText('Pool price changed. Match the updated amounts to reduce unused tokens.'),
    ).toBeVisible();
    expect(screen.getByText('Deposit details').closest('details')).not.toHaveAttribute('open');
    const details = screen.getByText('Deposit details').closest('details')!;
    expect(within(details).queryByText('Deposit BTC')).not.toBeInTheDocument();
    expect(within(details).getByText('Deposit USDC')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Match pool price' }));
    expect(quoteDepositCall).toHaveBeenLastCalledWith({
      poolId: POOL_ID,
      maxBaseAmount: '0.05',
      maxQuoteAmount: '2700',
      slippageBps: 50,
    });
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Request deposit' }));
    expect(prepare).not.toHaveBeenCalled();
    await act(async () => finish(updated));
    expect(screen.queryByRole('button', { name: 'Match pool price' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeEnabled();
    expect(screen.getByRole('group', { name: 'Deposit amounts' })).toHaveTextContent('2,700');
    await user.click(screen.getByRole('button', { name: 'Request deposit' }));
    await waitFor(() =>
      expect(prepare).toHaveBeenCalledExactlyOnceWith({
        quoteId: updated.quoteId,
        minLpOut: updated.minLpOut,
        minRatio: updated.minRatio,
        maxRatio: updated.maxRatio,
        settlementDeadline: updated.settlementDeadline,
      }),
    );
  });

  it('prepares with the quote’s bounds unchanged, signs its one hash and submits once', async () => {
    const prepareDeposit = vi.fn(() => Promise.resolve(DEPOSIT_PREPARATION));
    const submitDeposit = vi.fn(() => Promise.resolve(deposit({ status: 'SUBMITTING' })));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit,
          submitDeposit,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    await waitFor(() => expect(submitDeposit).toHaveBeenCalledTimes(1));
    // The ratio bounds are the venue's, sent back as given; nothing here edits them.
    expect(prepareDeposit).toHaveBeenCalledWith({
      quoteId: DEPOSIT_QUOTE.quoteId,
      minLpOut: DEPOSIT_QUOTE.minLpOut,
      minRatio: DEPOSIT_QUOTE.minRatio,
      maxRatio: DEPOSIT_QUOTE.maxRatio,
      settlementDeadline: DEPOSIT_QUOTE.settlementDeadline,
    });
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(signTransaction.mock.calls[0]?.[0]).toBe(PREPARED_HASH);
    expect(submitDeposit).toHaveBeenCalledWith({
      preparationId: DEPOSIT_PREPARATION.preparationId,
      signature: SIGNATURE,
    });
    const notice = (await screen.findByText('Submitting')).closest<HTMLElement>('[role="alert"]')!;
    expect(notice.textContent).not.toMatch(/settled|minted|credited/i);
  });

  it('refuses a preparation for another key or another hashing scheme before it reaches the wallet', async () => {
    const signTransaction = vi.fn();
    const submitDeposit = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () =>
            Promise.resolve({
              ...DEPOSIT_PREPARATION,
              hashingSchemeVersion: 2,
            }),
          submitDeposit,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(/hashing scheme 2/)).toBeInTheDocument();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitDeposit).not.toHaveBeenCalled();
  });

  it('holds a lost reply as an unknown outcome and never signs it again', async () => {
    let history: DepositRequest[] = [];
    const submitDeposit = vi.fn<DexClient['lp']['submitDeposit']>(() =>
      Promise.reject(new Error('The venue could not be reached.')),
    );
    const prepareDeposit = vi.fn(async () => DEPOSIT_PREPARATION);
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit,
          submitDeposit,
          deposits: () => Promise.resolve({ items: history, nextCursor: null }),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('Checking confirmation')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();

    // Seen in history is not resolved: neither status says the submission took effect.
    for (const [status, label] of [
      ['PREPARED', 'Awaiting your signature'],
      ['SUBMITTING', 'Submitting'],
    ] as const) {
      history = [deposit({ status })];
      expect(await within(await card('Your deposits')).findByText(label, {}, { timeout: 10_000 })).toBeInTheDocument();
      await openManage(user);
      expect(
        within(
          (await screen.findByRole('heading', { name: 'Track deposit' })).closest<HTMLElement>('[data-slot="card"]')!,
        ).getByText('Checking confirmation'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
      if (status === 'PREPARED') {
        submitDeposit.mockResolvedValueOnce(deposit({ status: 'SUBMITTING' }));
        await user.click(screen.getByRole('button', { name: 'Retry submission' }));
        expect(submitDeposit.mock.calls[1]).toEqual(submitDeposit.mock.calls[0]);
      }
    }

    history = [deposit({ status: 'READY' })];

    expect(
      await within(await card('Your deposits')).findByText('Queued for settlement', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    await openManage(user);
    await waitFor(() => expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument());
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(submitDeposit).toHaveBeenCalledTimes(2);
    expect(prepareDeposit).toHaveBeenCalledOnce();
  });

  it('treats a submit the venue refused before dispatch as definitive, and offers a new quote', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    let refuse!: (error: Error) => void;
    const submitDeposit = vi.fn(
      () =>
        new Promise<DepositRequest>((_resolve, reject) => {
          refuse = reject;
        }),
    );
    const user = desk({
      lp: {
        quoteDeposit: quoteDepositCall,
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit,
        deposits: () =>
          Promise.resolve({
            items: [deposit({ status: 'PREPARED' })],
            nextCursor: null,
          }),
      },
    });

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));
    await waitFor(() => expect(submitDeposit).toHaveBeenCalledOnce());
    user.remountDesk();
    await openManage(user);
    expect(await screen.findByText('Checking confirmation')).toBeInTheDocument();
    await act(async () => refuse(new DomainError('Request a new quote', 'CONFLICT', 'PREPARATION_EXPIRED')));

    expect(await screen.findByText('Signing window closed')).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();

    await quoteDeposit(user);
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();
    expect(quoteDepositCall).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Request deposit' }));
    await waitFor(() => expect(submitDeposit).toHaveBeenCalledTimes(2));
    await act(async () => refuse(new Error('Submission reply lost')));
    expect(await screen.findByText('Checking confirmation')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry submission' }));
    await waitFor(() => expect(submitDeposit).toHaveBeenCalledTimes(3));
    await act(async () => refuse(new DomainError('Request a new quote', 'CONFLICT', 'PREPARATION_EXPIRED')));
    expect(await screen.findByText('Signing window closed')).toBeVisible();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    expect(screen.getByRole('button', { name: 'Review deposit' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();
    expect(screen.queryByText('Signing window closed')).not.toBeInTheDocument();
    expect(quoteDepositCall).toHaveBeenCalledTimes(3);
  });

  it('signs with the key index the trader chose', async () => {
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
          submitDeposit: () => Promise.resolve(deposit({ status: 'SUBMITTING' })),
        },
      },
      signingWallet({ signTransaction }),
      <KeyIndexPage />,
    );

    const index = screen.getByLabelText('Canton key index');
    await user.clear(index);
    await user.type(index, '3');
    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    expect(signTransaction.mock.calls[0]?.[1]).toBe(3);
  });

  it('reads back an expired preparation’s request, rather than replacing it', async () => {
    const signTransaction = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () =>
            Promise.reject(new DomainError('This preparation has expired', 'CONFLICT', 'PREPARATION_EXPIRED')),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('This quote already has a request')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('signs nothing once the venue refuses the trader’s pool access', async () => {
    const signTransaction = vi.fn();
    const submitDeposit = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () => Promise.reject(ACCESS_REFUSED),
          submitDeposit,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitDeposit).not.toHaveBeenCalled();
  });

  it('treats an access or pause refusal at submit as final, not as an unknown outcome', async () => {
    const submitDeposit = vi.fn().mockRejectedValueOnce(ACCESS_REFUSED).mockRejectedValue(PAUSE_REFUSED);
    const user = desk({
      lp: {
        quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit,
      },
    });

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('Pool paused')).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
    expect(submitDeposit).toHaveBeenCalledTimes(2);
  });

  it('asks for no deposit into a pool the trader’s current access does not open', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Pool catalogue unavailable'))
      .mockResolvedValue([POOL_SUMMARY]);
    const user = desk({
      pools: {
        list,
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
      },
      onboarding: {
        mine: () =>
          Promise.resolve(
            onboarded({
              ledgerSteps: onboarded().ledgerSteps.map((step) => ({
                ...step,
                status: 'PENDING' as const,
              })),
            }),
          ),
      },
    });

    expect(await screen.findByText('Pool catalogue unavailable')).toBeInTheDocument();
    expect(screen.queryByText('No pools are open to you')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No pools are open to you')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review deposit' })).not.toBeInTheDocument();
  });
});

describe('confirmed deposit drafts', () => {
  function pendingDeposit(overrides: Parts['lp'] = {}) {
    let history: DepositRequest[] = [];
    const user = desk({
      lp: {
        quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit: () => Promise.resolve(deposit({ status: 'READY' })),
        getDeposit: () => Promise.resolve(history.find((request) => request.requestId === 'deposit-0001') ?? deposit()),
        deposits: () => Promise.resolve({ items: history, nextCursor: null }),
        ...overrides,
      },
    });
    return {
      user,
      async show(items: DepositRequest[]) {
        history = items;
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      },
      async submit() {
        await quoteDeposit(user);
        await user.click(await screen.findByRole('button', { name: 'Request deposit' }));
      },
    };
  }

  it('preserves a new deposit and its quote error when an earlier deposit settles', async () => {
    const quote = vi.fn().mockResolvedValueOnce(DEPOSIT_QUOTE).mockRejectedValueOnce(new Error('Quote unavailable'));
    const flow = pendingDeposit({ quoteDeposit: quote });
    await openDeposit(flow.user);
    await flow.user.click(screen.getByRole('button', { name: /^Request settings/ }));
    const slippage = await screen.findByLabelText('Maximum slippage (bps)');
    await flow.user.clear(slippage);
    await flow.user.type(slippage, '75');
    await flow.user.keyboard('{Escape}');
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByText('Quote unavailable')).toBeInTheDocument();

    await flow.show([deposit({ status: 'SETTLED' })]);
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    expect(screen.getByLabelText('Deposit BTC')).not.toHaveAttribute('aria-invalid');
    await flow.user.click(screen.getByRole('button', { name: /^Request settings/ }));
    expect(screen.getByLabelText('Maximum slippage (bps)')).toHaveValue('75');
    await flow.user.keyboard('{Escape}');
    expect(screen.getByRole('heading', { name: 'Set your position' })).toBeInTheDocument();
    expect(screen.getByText('Quote unavailable')).toBeInTheDocument();
  });

  it('preserves an edited draft and its new quote even when the amounts were changed back', async () => {
    const flow = pendingDeposit();
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    const amount = screen.getByLabelText('Deposit BTC');
    await flow.user.clear(amount);
    await flow.user.type(amount, '0.05');
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();

    await flow.show([deposit({ status: 'SETTLED' })]);
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeEnabled();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
  });

  it.each(['READY', 'UNRESOLVED', 'FAILED', 'CANCELLED'] as const)(
    'keeps the draft for %s and ignores an unrelated settled deposit',
    async (status) => {
      const flow = pendingDeposit();
      await flow.submit();
      expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
      await openDeposit(flow.user);
      await flow.show([deposit({ status }), deposit({ requestId: 'another-deposit', status: 'SETTLED' })]);
      expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
      expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
    },
  );

  it('keeps the recovered receipt and clears its matching draft after confirmed settlement', async () => {
    const flow = pendingDeposit({
      submitDeposit: () => Promise.reject(new Error('Reply lost')),
    });
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await flow.show([deposit({ status: 'SETTLED' })]);
    expect(await screen.findByText('The ledger confirmed settlement.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Track deposit' })).toBeInTheDocument();
    await flow.user.click(screen.getByRole('button', { name: 'New deposit' }));
    await waitFor(() => expect(screen.getByLabelText('Deposit BTC')).toHaveValue(''));
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('');
    expect(screen.queryByText('Reply lost')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
  });

  it('keeps an immediately settled receipt until the trader starts a new deposit', async () => {
    const flow = pendingDeposit({
      submitDeposit: () => Promise.resolve(deposit({ status: 'SETTLED' })),
    });
    await flow.submit();
    expect(await screen.findByText('The ledger confirmed settlement.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Track deposit' })).toBeInTheDocument();
    await flow.user.click(screen.getByRole('button', { name: 'New deposit' }));
    await waitFor(() => expect(screen.getByLabelText('Deposit BTC')).toHaveValue(''));
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('');
  });

  it('keeps history paging available after closing a submitted deposit', async () => {
    let current = deposit();
    const flow = pendingDeposit({
      getDeposit: () => Promise.resolve(current),
      deposits: (query) =>
        Promise.resolve({
          items: query?.cursor ? [deposit({ requestId: 'old-deposit', status: 'CANCELLED' })] : [current],
          nextCursor: query?.cursor ? null : 'older',
        }),
    });
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    const history = await card('Your deposits');
    await flow.user.click(within(history).getByRole('button', { name: 'Older' }));
    expect(await within(history).findByText('Cancelled, funds returned')).toBeInTheDocument();

    current = deposit({ status: 'SETTLED' });
    await flow.show([]);
    expect(within(history).getByRole('button', { name: 'Newer' })).toBeEnabled();
    await flow.user.click(within(history).getByRole('button', { name: 'Newer' }));
    expect(await within(history).findByText('Settled')).toBeInTheDocument();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('');
  });

  it('preserves a pending new quote when the earlier deposit settles', async () => {
    let finish!: (quote: typeof DEPOSIT_QUOTE) => void;
    const quote = vi
      .fn()
      .mockResolvedValueOnce(DEPOSIT_QUOTE)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const flow = pendingDeposit({ quoteDeposit: quote });
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    await flow.show([deposit({ status: 'SETTLED' })]);
    await act(async () => finish(DEPOSIT_QUOTE));
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeEnabled();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
  });
});

describe('positions and redemption', () => {
  const HELD: LpPositions = { items: [position()], asOfOffset: 4821 };
  const REDEEM = 'Amounts';

  it.each(['remaining position', 'fully removed position'])(
    'polls a signed withdrawal with a %s while preserving the Add draft and settled receipt',
    async (scenario) => {
      let current = withdrawal();
      const get = vi.fn(() => Promise.resolve(current));
      const balances = vi.fn(() => Promise.resolve(BALANCES));
      const submit = vi.fn(() => Promise.resolve(withdrawal()));
      const user = desk({
        tokens: { balances },
        lp: {
          positions: () =>
            Promise.resolve(
              scenario === 'fully removed position' && current.status === 'SETTLED'
                ? { items: [], asOfOffset: 4822 }
                : HELD,
            ),
          quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
          prepareWithdrawal: () => Promise.resolve(WITHDRAWAL_PREPARATION),
          submitWithdrawal: submit,
          getWithdrawal: get,
          withdrawals: () =>
            current.status === 'SETTLED'
              ? Promise.reject(new Error('History refresh unavailable'))
              : Promise.resolve({ items: [withdrawal()], nextCursor: null }),
        },
      });
      await openWithdrawal(user);
      await user.type(screen.getByLabelText('LP to remove'), '100');
      await user.click(screen.getByRole('button', { name: 'Review withdrawal' }));
      expect(await screen.findByRole('heading', { name: 'Review withdrawal' })).toHaveFocus();
      expect(screen.getByText(/0.5% slippage/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Request withdrawal' }));
      expect(await screen.findByRole('heading', { name: 'Track withdrawal' })).toHaveFocus();
      await waitFor(() =>
        expect(get).toHaveBeenCalledWith('withdraw-0001', expect.objectContaining({ signal: expect.any(AbortSignal) })),
      );
      await user.click(screen.getByRole('tab', { name: 'Add liquidity' }));
      await user.type(screen.getByLabelText('Deposit BTC'), '0.04');
      const reads = balances.mock.calls.length;
      current = withdrawal({ status: 'SETTLED' });
      await waitFor(() => expect(balances.mock.calls.length).toBeGreaterThan(reads), { timeout: 6_000 });
      expect(get.mock.calls.length).toBeGreaterThan(1);
      expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.04');
      expect(screen.getByLabelText('Deposit BTC')).toHaveFocus();
      await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
      expect(screen.getByRole('heading', { name: 'Track withdrawal' })).toBeInTheDocument();
      expect(screen.getByText('The ledger confirmed settlement.')).toBeInTheDocument();
      expect(
        screen.getByRole('list', { name: 'Remove liquidity progress' }).querySelector('[aria-current="step"]'),
      ).toHaveTextContent('Track');
      await user.click(screen.getByRole('button', { name: 'New withdrawal' }));
      expect(screen.getByLabelText('LP to remove')).toHaveValue('');
      if (scenario === 'fully removed position') {
        expect(screen.getByLabelText('LP to remove')).toHaveAccessibleDescription(/0 LP available/);
      }
      await user.click(screen.getByRole('tab', { name: 'Add liquidity' }));
      expect(screen.getByLabelText('Deposit BTC')).toHaveValue('0.04');
      expect(submit).toHaveBeenCalledTimes(1);
    },
  );

  it('reads an ambiguous withdrawal directly and opens activity at its exact request', async () => {
    let history: ReturnType<typeof withdrawal>[] = [];
    let finish!: (request: ReturnType<typeof withdrawal>) => void;
    const get = vi.fn<DexClient['lp']['getWithdrawal']>(
      () =>
        new Promise<ReturnType<typeof withdrawal>>((resolve) => {
          finish = resolve;
        }),
    );
    const submit = vi.fn<DexClient['lp']['submitWithdrawal']>(() => Promise.reject(new Error('Reply lost')));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          positions: () => Promise.resolve(HELD),
          quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
          prepareWithdrawal: () => Promise.resolve(WITHDRAWAL_PREPARATION),
          submitWithdrawal: submit,
          getWithdrawal: get,
          withdrawals: () => Promise.resolve({ items: history, nextCursor: null }),
        },
      },
      signingWallet({ signTransaction }),
    );
    await openWithdrawal(user);
    await user.type(screen.getByLabelText('LP to remove'), '100');
    await user.click(screen.getByRole('button', { name: 'Review withdrawal' }));
    await user.click(await screen.findByRole('button', { name: 'Request withdrawal' }));
    expect(await screen.findByText('Checking confirmation')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request withdrawal' })).not.toBeInTheDocument();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    submit.mockResolvedValueOnce(withdrawal());
    await user.click(screen.getByRole('button', { name: 'Retry submission' }));
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    await act(async () => finish(withdrawal()));
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    expect(screen.queryByText('Reply lost')).not.toBeInTheDocument();
    history = [withdrawal()];
    get.mockRejectedValue(new Error('Selected withdrawal unavailable'));
    await user.click(screen.getByRole('button', { name: 'View activity' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(get.mock.calls.at(-1)?.[0]).toBe('withdraw-0001');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    const details = await screen.findByRole('dialog', { name: 'BTC / USDC withdrawal withdraw-0001' });
    expect(within(details).getByText('withdraw-0001')).toBeInTheDocument();
    expect(within(details).getByText('Queued for settlement')).toBeVisible();
    expect(screen.getByText('Selected withdrawal unavailable')).toBeInTheDocument();
    get.mockResolvedValueOnce(withdrawal());
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.queryByText('Selected withdrawal unavailable')).not.toBeInTheDocument();
    history = [
      withdrawal({
        status: 'SETTLED',
        result: { actualLpBurned: '100', actualBaseOut: '0.04', actualQuoteOut: '2400' },
      }),
    ];
    get.mockRejectedValue(new Error('Selected withdrawal refresh failed'));
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(within(details).getByText('Settled')).toBeVisible();
    expect(within(details).queryByText('Queued for settlement')).not.toBeInTheDocument();
    expect(within(details).getByText('0.04 BTC + 2,400.00 USDC')).toBeVisible();
    expect(screen.getByText('Selected withdrawal refresh failed')).toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('describes LP precision before entering a withdrawal amount', async () => {
    const user = desk({ lp: { positions: () => Promise.resolve(HELD) } });
    await openWithdrawal(user);
    expect(screen.getByLabelText('LP to remove')).toHaveAccessibleDescription(/Up to 10 decimal places/);
    expect(screen.getByLabelText('LP to remove')).toHaveAccessibleDescription(/1,124\.7448713915 LP available/);
  });

  it('lists what the trader owns and redeems it with current pool access, pool by pool', async () => {
    const quoteWithdrawal = vi.fn(() => Promise.resolve(WITHDRAWAL_QUOTE));
    const prepareWithdrawal = vi.fn(() => Promise.resolve(WITHDRAWAL_PREPARATION));
    const submitWithdrawal = vi
      .fn(() => Promise.resolve(withdrawal({ status: 'SUBMITTING' })))
      .mockRejectedValueOnce(new Error('Submission reply lost'))
      .mockRejectedValueOnce(new DomainError('The settlement deadline has elapsed', 'CONFLICT', 'DEADLINE_ELAPSED'));
    // A second pool the trader may trade, which an operator has paused.
    const paused = position({
      poolId: '00pool00ethusdc',
      poolName: 'ETH / USDC',
    });
    const [attestation, access] = onboarded().ledgerSteps;
    const user = desk({
      onboarding: {
        mine: () =>
          Promise.resolve(
            onboarded({
              ledgerSteps: [attestation!, access!, { ...access!, key: accessStep(paused.poolId) }],
            }),
          ),
      },
      pools: {
        access: () =>
          Promise.resolve(
            [POOL_ID, paused.poolId].map((poolId) => ({
              poolId,
              hasAccess: true,
              request: null,
            })),
          ),
        list: () =>
          Promise.resolve([
            {
              poolId: paused.poolId,
              name: paused.poolName,
              paused: true,
              pausedAt: PAUSED_AT,
            },
            POOL_SUMMARY,
          ]),
      },
      lp: {
        positions: () => Promise.resolve({ items: [position(), paused], asOfOffset: 4821 }),
        quoteWithdrawal,
        prepareWithdrawal,
        submitWithdrawal,
      },
    });

    const table = await card('Your positions');
    expect(await within(table).findAllByText('91.835%')).toHaveLength(2);
    const pausedRow = within(table).getByRole('heading', { name: 'ETH / USDC' }).closest('article')!;
    expect(within(pausedRow).getByText('Paused')).toBeInTheDocument();

    // The deposit ticket opens on the paused pool; the withdrawal follows its own position's pool.
    await user.click(
      within(pausedRow).getByRole('button', {
        name: 'Manage position · ETH / USDC',
      }),
    );
    await user.click(screen.getByRole('tab', { name: 'Add liquidity' }));
    const depositing = await card('Amounts');
    const selected = await card('Selected pool');
    const pausedStatus = within(selected).getByText('Pool status').closest('[role="status"]')!;
    expect(pausedStatus).toHaveTextContent('Paused since');
    expect(pausedStatus).toHaveTextContent('New deposits are on hold.');
    expect(screen.getAllByText('Pool status')).toHaveLength(1);
    expect(within(depositing).queryByText('Pool status')).not.toBeInTheDocument();
    expect(within(depositing).getByRole('button', { name: 'Review deposit' })).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    expect(await screen.findByRole('button', { name: 'Review withdrawal' })).toBeDisabled();
    expect(pausedStatus).toHaveTextContent('New withdrawals are on hold.');
    expect(pausedStatus).not.toHaveTextContent('New deposits are on hold.');
    expect(screen.getAllByText('Pool status')).toHaveLength(1);
    expect(within(await card('Amounts')).queryByText('Pool status')).not.toBeInTheDocument();
    await backPositions(user);
    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    expect(
      within(await card('Selected pool'))
        .getByText('Pool status')
        .closest('[role="status"]'),
    ).toHaveTextContent('Active');
    expect(screen.getAllByText('Pool status')).toHaveLength(1);
    expect(within(ticket).queryByText('Pool status')).not.toBeInTheDocument();
    await user.type(within(ticket).getByLabelText('LP to remove'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));

    expect(quoteWithdrawal).toHaveBeenCalledWith({
      poolId: POOL_ID,
      lpAmount: '100',
      slippageBps: 50,
    });
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));

    await waitFor(() => expect(submitWithdrawal).toHaveBeenCalledTimes(1));
    expect(await within(ticket).findByText('Checking confirmation')).toBeVisible();
    await user.click(within(ticket).getByRole('button', { name: 'Retry submission' }));
    expect(await within(ticket).findByText('Deadline elapsed')).toBeVisible();
    expect(within(ticket).queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(within(ticket).getByLabelText('LP to remove')).toHaveValue('100');
    expect(within(ticket).getByRole('button', { name: 'Review withdrawal' })).toBeEnabled();
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));
    expect(await within(ticket).findByRole('button', { name: 'Request withdrawal' })).toBeEnabled();
    expect(within(ticket).queryByText('Deadline elapsed')).not.toBeInTheDocument();
    await user.click(within(ticket).getByRole('button', { name: 'Request withdrawal' }));
    await waitFor(() => expect(submitWithdrawal).toHaveBeenCalledTimes(3));
    expect(prepareWithdrawal).toHaveBeenCalledWith({
      quoteId: WITHDRAWAL_QUOTE.quoteId,
      minBaseOut: WITHDRAWAL_QUOTE.minBaseOut,
      minQuoteOut: WITHDRAWAL_QUOTE.minQuoteOut,
      settlementDeadline: WITHDRAWAL_QUOTE.settlementDeadline,
    });
  });

  it('still lists a position once pool access lapses, but offers no withdrawal', async () => {
    const quoteWithdrawal = vi.fn();
    const signTransaction = vi.fn();
    const user = desk(
      {
        onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: {
          access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
        },
        lp: { positions: () => Promise.resolve(HELD), quoteWithdrawal },
      },
      signingWallet({ signTransaction }),
    );

    expect(await screen.findByText('No pools are open to you')).toBeInTheDocument();
    const table = await card('Your positions');
    expect(await within(table).findByText('91.835%')).toBeInTheDocument();
    await openWithdrawal(user);
    expect(await screen.findByRole('button', { name: 'Review withdrawal' })).toBeDisabled();
    expect(quoteWithdrawal).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('blocks an open withdrawal and ignores a late preparation after access disappears', async () => {
    let finish!: (value: typeof WITHDRAWAL_PREPARATION) => void;
    const prepareWithdrawal = vi.fn(
      () =>
        new Promise<typeof WITHDRAWAL_PREPARATION>((resolve) => {
          finish = resolve;
        }),
    );
    const submitWithdrawal = vi.fn();
    const signTransaction = vi.fn();
    const wallet = signingWallet({ signTransaction });
    const session: Session = {
      mode: 'keycloak',
      current: TRADER,
      loading: false,
    };
    const lp = {
      positions: () => Promise.resolve(HELD),
      quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
      prepareWithdrawal,
      submitWithdrawal,
    };
    const show = (client: DexClient) => (
      <DexProvider client={client} session={session} wallet={wallet}>
        <LiquidityDesk onGoToOnboarding={() => {}} />
      </DexProvider>
    );
    const view = render(show(liquidityClient({ lp })));
    const user = userEvent.setup();
    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to remove'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));
    await waitFor(() => expect(prepareWithdrawal).toHaveBeenCalledOnce());

    view.rerender(
      show(
        liquidityClient({
          lp,
          onboarding: { mine: () => Promise.resolve(withoutAccess()) },
          pools: {
            access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
          },
        }),
      ),
    );
    expect(await screen.findByText('Pool access is required')).toBeInTheDocument();
    await act(async () => finish(WITHDRAWAL_PREPARATION));
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitWithdrawal).not.toHaveBeenCalled();
    if (!screen.queryByRole('navigation', { name: 'Breadcrumb' })) await openWithdrawal(user);
    expect(screen.getByRole('button', { name: /^(Review|Request) withdrawal$/ })).toBeDisabled();
  });

  it('signs no withdrawal once the venue refuses the trader’s pool access', async () => {
    const signTransaction = vi.fn();
    const submitWithdrawal = vi.fn();
    const user = desk(
      {
        lp: {
          positions: () => Promise.resolve(HELD),
          quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
          prepareWithdrawal: () => Promise.reject(ACCESS_REFUSED),
          submitWithdrawal,
        },
      },
      signingWallet({ signTransaction }),
    );

    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to remove'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));

    expect(await within(ticket).findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(within(ticket).getByRole('button', { name: 'Request withdrawal' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitWithdrawal).not.toHaveBeenCalled();
  });

  it('will not redeem more LP than the position has available', async () => {
    const quoteWithdrawal = vi.fn();
    const user = desk({
      lp: {
        positions: () =>
          Promise.resolve({
            items: [position({ availableLp: '10', allocatedLp: '5' })],
            asOfOffset: 1,
          }),
        quoteWithdrawal,
      },
    });

    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to remove'), '11');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));

    expect(await within(ticket).findByText('You have 10.00 LP available.')).toBeInTheDocument();
    expect(quoteWithdrawal).not.toHaveBeenCalled();
  });

  it('refreshes settled holdings and positions, then reads the pool when managed, even if the other history fails', async () => {
    let history: DepositRequest[] = [deposit({ status: 'READY' })];
    const positions = vi.fn(() => Promise.resolve(HELD));
    const balances = vi.fn(() => Promise.resolve(BALANCES));
    const get = vi.fn(() => Promise.resolve(EMPTY_POOL));
    const user = desk({
      pools: { get },
      tokens: { balances, faucetStatus: () => Promise.resolve(CLAIMED) },
      lp: {
        positions,
        deposits: () => Promise.resolve({ items: history, nextCursor: null }),
        withdrawals: () => Promise.reject(new Error('The venue could not be reached.')),
      },
    });

    expect(await within(await card('Your deposits')).findByText('Queued for settlement')).toBeInTheDocument();
    const reads = {
      positions: positions.mock.calls.length,
      balances: balances.mock.calls.length,
      pool: get.mock.calls.length,
    };

    history = [
      deposit({
        status: 'SETTLED',
        result: {
          actualBaseIn: '0.05',
          actualQuoteIn: '3000',
          actualBaseRefund: '0',
          actualQuoteRefund: '0',
          actualLpOut: '12.2474486745',
        },
      }),
    ];

    expect(
      await within(await card('Your deposits')).findByText('Settled', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    expect(screen.getByText('12.2474486745 LP minted')).toBeInTheDocument();
    await waitFor(() => {
      expect(positions.mock.calls.length).toBeGreaterThan(reads.positions);
      expect(balances.mock.calls.length).toBeGreaterThan(reads.balances);
    });
    await openDeposit(user);
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads.pool));
  });

  it('reads the pool again once the initial deposit settles, so it is no longer empty', async () => {
    let history: DepositRequest[] = [deposit({ status: 'READY' })];
    let detail = EMPTY_POOL;
    const user = desk({
      pools: { get: () => Promise.resolve(detail) },
      lp: {
        deposits: () => Promise.resolve({ items: history, nextCursor: null }),
      },
    });
    await openDeposit(user);

    expect(await screen.findByText(/^Empty pool/)).toBeInTheDocument();

    detail = POOL;
    history = [deposit({ status: 'SETTLED' })];

    expect(await screen.findByText('Fee 30 bps', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.queryByText(/^Empty pool/)).not.toBeInTheDocument();
  });
});

describe('what a settled request did', () => {
  it('details the actual amounts the ledger moved for each kind', async () => {
    const user = desk({
      lp: {
        deposits: () =>
          Promise.resolve({
            items: [
              deposit({
                status: 'SETTLED',
                result: {
                  actualBaseIn: '0.05',
                  actualQuoteIn: '2990',
                  actualBaseRefund: '0',
                  actualQuoteRefund: '10',
                  actualLpOut: '12.2270',
                },
              }),
            ],
            nextCursor: null,
          }),
        withdrawals: () =>
          Promise.resolve({
            items: [
              withdrawal({
                status: 'SETTLED',
                result: {
                  actualLpBurned: '100',
                  actualBaseOut: '0.41',
                  actualQuoteOut: '24500',
                },
              }),
            ],
            nextCursor: null,
          }),
      },
    });

    const valueOf = (dialog: HTMLElement, label: string) =>
      within(dialog).getByText(label).nextElementSibling!.textContent;

    const deposits = await card('Your deposits');
    await user.click(
      await within(deposits).findByRole('button', {
        name: 'Details for deposit deposit-0001',
      }),
    );
    const depositDetail = await screen.findByRole('dialog');
    expect(valueOf(depositDetail, 'Accepted')).toBe('0.05 BTC + 2,990.00 USDC');
    expect(valueOf(depositDetail, 'Refunded')).toBe('0.00 BTC + 10.00 USDC');
    expect(valueOf(depositDetail, 'LP minted')).toBe('12.227 LP');
    // Amounts say "LP"; the pool's own LP instrument is named in full here.
    expect(within(depositDetail).getByText('LP-BTC-USDC')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const withdrawals = await card('Your withdrawals');
    await user.click(
      await within(withdrawals).findByRole('button', {
        name: 'Details for withdrawal withdraw-0001',
      }),
    );
    const withdrawalDetail = await screen.findByRole('dialog');
    expect(valueOf(withdrawalDetail, 'LP burned')).toBe('100.00 LP');
    expect(valueOf(withdrawalDetail, 'Paid out')).toBe('0.41 BTC + 24,500.00 USDC');
  });
});

describe('recovering an expired request', () => {
  const EXPIRED = deposit({ status: 'EXPIRED', canRecover: true });
  const RECOVERY = {
    ...DEPOSIT_PREPARATION,
    action: 'RECOVER' as const,
    recoveryEffects: [
      {
        allocationCid: '00alloc0011',
        instrument: BTC,
        amount: '0.05',
        kind: 'RETURN_FUNDS' as const,
      },
      {
        allocationCid: '00alloc0012',
        instrument: USDC,
        amount: '3000',
        kind: 'RETURN_FUNDS' as const,
      },
      {
        allocationCid: '00alloc0013',
        instrument: LP,
        amount: '0',
        kind: 'RELEASE_PERMISSION' as const,
      },
    ],
  };

  it('says an elapsed deadline is not a recovery, and offers one only where the venue does', async () => {
    desk({
      lp: {
        deposits: () =>
          Promise.resolve({
            items: [
              deposit({ requestId: 'deposit-0002' }),
              EXPIRED,
              deposit({ requestId: 'deposit-0003', status: 'EXPIRED' }),
            ],
            nextCursor: null,
          }),
      },
    });

    const history = await card('Your deposits');
    expect(await within(history).findAllByText('Deadline elapsed')).toHaveLength(2);
    expect(within(history).getAllByRole('button', { name: 'Recover funds' })).toHaveLength(1);
    expect(within(history).queryByText('Funds recovered')).not.toBeInTheDocument();
  });

  it('shows what comes back and what is only released, then signs and reports it as under way', async () => {
    let answered = EXPIRED;
    const prepareDepositCancellation = vi.fn(() => Promise.resolve(RECOVERY));
    const submitDepositCancellation = vi.fn(async () => {
      answered = deposit({ status: 'RECOVERING' });
      return answered;
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          deposits: () => Promise.resolve({ items: [answered], nextCursor: null }),
          prepareDepositCancellation,
          submitDepositCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );

    await user.click(
      await within(await card('Your deposits')).findByRole('button', {
        name: 'Recover funds',
      }),
    );

    const effects = await screen.findByRole('list', {
      name: 'What this recovery releases',
    });
    expect(within(effects).getByText('Returns 0.05 BTC')).toBeInTheDocument();
    expect(within(effects).getByText('Returns 3,000.00 USDC')).toBeInTheDocument();
    expect(within(effects).getByText('Releases LP receipt permission (no funds returned)')).toBeInTheDocument();
    expect(effects.textContent).not.toMatch(/\b0(\.0+)? LP/);
    // Nothing is signed until the trader has read what the recovery does.
    expect(signTransaction).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Sign recovery' }));

    await waitFor(() =>
      expect(submitDepositCancellation).toHaveBeenCalledWith(EXPIRED.requestId, {
        preparationId: RECOVERY.preparationId,
        signature: SIGNATURE,
      }),
    );
    expect(prepareDepositCancellation).toHaveBeenCalledWith(EXPIRED.requestId);
    expect(signTransaction.mock.calls[0]?.[0]).toBe(PREPARED_HASH);
    expect(await within(await card('Your deposits')).findByText('Recovering funds')).toBeInTheDocument();
    expect(screen.queryByText('Funds recovered')).not.toBeInTheDocument();
  });

  it('keeps the recovery review and its error after a dismissed signature, then retries the same preparation', async () => {
    const prepareRecovery = vi.fn(async () => RECOVERY);
    const submitRecovery = vi.fn(async () => deposit({ status: 'RECOVERING' }));
    const onRecovered = vi.fn();
    const sign = vi
      .fn()
      .mockRejectedValueOnce(new WalletError('rejected', 'You dismissed the MetaMask prompt.'))
      .mockResolvedValue(SIGNATURE);
    render(
      <DexProvider client={testClient({})} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <LiquidityHistory
          title="Your deposits"
          history={{
            activity: {
              data: { items: [EXPIRED], nextCursor: null },
              loading: false,
              error: undefined,
              reload: vi.fn(),
            },
            recovering: undefined,
            dispatched: vi.fn(),
            recoverySubmissions: {},
            submitRecovery,
            olderCursor: undefined,
            canShowNewer: false,
            showOlder: vi.fn(),
            showNewer: vi.fn(),
          }}
          balances={BALANCES.balances}
          signer={{ sign }}
          openPoolIds={[POOL_ID]}
          prepareRecovery={prepareRecovery}
          onRecovered={onRecovered}
        />
      </DexProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Recover funds' }));
    const review = await screen.findByRole('dialog', { name: 'Review recovery · BTC / USDC' });
    await user.click(within(review).getByRole('button', { name: 'Sign recovery' }));

    expect(await within(review).findByText(/You dismissed the MetaMask prompt/)).toBeVisible();
    expect(within(review).getByText('Returns 0.05 BTC')).toBeVisible();
    expect(within(review).getByRole('button', { name: 'Sign recovery' })).toBeEnabled();
    expect(submitRecovery).not.toHaveBeenCalled();
    expect(onRecovered).not.toHaveBeenCalled();
    await user.click(within(review).getByRole('button', { name: 'Sign recovery' }));

    await waitFor(() => expect(onRecovered).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(prepareRecovery).toHaveBeenCalledOnce();
    expect(sign).toHaveBeenCalledTimes(2);
    expect(submitRecovery).toHaveBeenCalledExactlyOnceWith(EXPIRED.requestId, {
      preparationId: RECOVERY.preparationId,
      signature: SIGNATURE,
    });
  });

  it('retains a sent recovery across tab remounts and failed reads, retrying only its existing signature', async () => {
    let rejectSubmission!: (cause: Error) => void;
    let rejectHistory!: (cause: Error) => void;
    let answered = EXPIRED;
    const deposits = vi
      .fn()
      .mockResolvedValueOnce({ items: [EXPIRED], nextCursor: null })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectHistory = reject;
          }),
      )
      .mockImplementation(async () => ({ items: [answered], nextCursor: null }));
    const prepareDepositCancellation = vi.fn(async () => RECOVERY);
    const submitDepositCancellation = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DepositRequest>((_, reject) => {
            rejectSubmission = reject;
          }),
      )
      .mockImplementation(async () => {
        answered = deposit({ status: 'RECOVERING' });
        return answered;
      });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: FINGERPRINT,
    }));
    const user = desk(
      { lp: { deposits, prepareDepositCancellation, submitDepositCancellation } },
      signingWallet({ signTransaction }),
    );
    await user.click(within(await card('Your deposits')).getByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));
    await waitFor(() => expect(submitDepositCancellation).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recover funds' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Withdrawals' }));
    await user.click(screen.getByRole('tab', { name: 'Deposits' }));
    expect(await screen.findByRole('button', { name: 'Retry recovery' })).toBeDisabled();

    await act(async () => rejectSubmission(new Error('Recovery reply lost')));
    await waitFor(() => expect(deposits).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Retry recovery' })).toHaveAccessibleDescription(
      'Checking recovery confirmation. No new signature is needed.',
    );
    expect(screen.queryByRole('button', { name: 'Recover funds' })).not.toBeInTheDocument();
    await act(async () => rejectHistory(new Error('History unavailable')));
    expect(await screen.findByText('History unavailable')).toBeVisible();
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(deposits).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText('History unavailable')).not.toBeInTheDocument());
    expect(screen.getByText('Deadline elapsed')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Recover funds' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry recovery' }));

    await waitFor(() => expect(submitDepositCancellation).toHaveBeenCalledTimes(2));
    expect(submitDepositCancellation.mock.calls[1]).toEqual(submitDepositCancellation.mock.calls[0]);
    expect(submitDepositCancellation.mock.calls[1]).toEqual([
      EXPIRED.requestId,
      { preparationId: RECOVERY.preparationId, signature: SIGNATURE },
    ]);
    expect(await screen.findByText('Recovering funds')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry recovery' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign recovery' })).not.toBeInTheDocument();
    expect(prepareDepositCancellation).toHaveBeenCalledOnce();
    expect(signTransaction).toHaveBeenCalledOnce();
  });

  it('retains an uncertain signed recovery when a replay is refused before dispatch', async () => {
    let answered = EXPIRED;
    const prepareDepositCancellation = vi.fn(async () => RECOVERY);
    const submitDepositCancellation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Recovery reply lost'))
      .mockRejectedValueOnce(ACCESS_REFUSED)
      .mockImplementation(async () => {
        answered = deposit({ status: 'RECOVERING' });
        return answered;
      });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: FINGERPRINT,
    }));
    const user = desk(
      {
        lp: {
          deposits: async () => ({ items: [answered], nextCursor: null }),
          prepareDepositCancellation,
          submitDepositCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );
    await user.click(within(await card('Your deposits')).getByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));
    expect(await screen.findByText('Recovery reply lost')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry recovery' }));
    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry recovery' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Recover funds' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign recovery' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Withdrawals' }));
    await user.click(screen.getByRole('tab', { name: 'Deposits' }));
    await user.click(await screen.findByRole('button', { name: 'Retry recovery' }));

    await waitFor(() => expect(submitDepositCancellation).toHaveBeenCalledTimes(3));
    expect(submitDepositCancellation.mock.calls[1]).toEqual(submitDepositCancellation.mock.calls[0]);
    expect(submitDepositCancellation.mock.calls[2]).toEqual(submitDepositCancellation.mock.calls[0]);
    expect(submitDepositCancellation.mock.calls[2]).toEqual([
      EXPIRED.requestId,
      { preparationId: RECOVERY.preparationId, signature: SIGNATURE },
    ]);
    expect(await screen.findByText('Recovering funds')).toBeVisible();
    expect(prepareDepositCancellation).toHaveBeenCalledOnce();
    expect(signTransaction).toHaveBeenCalledOnce();
  });

  it('retires an unsigned expired recovery so the trader can prepare it again', async () => {
    const fresh = { ...RECOVERY, preparationId: 'recovery-fresh-preparation' };
    const prepareDepositCancellation = vi
      .fn()
      .mockResolvedValueOnce({ ...RECOVERY, expiresAt: new Date(Date.now() - 1_000).toISOString() })
      .mockResolvedValue(fresh);
    const submitDepositCancellation = vi.fn(async () => deposit({ status: 'RECOVERING' }));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: FINGERPRINT,
    }));
    const user = desk(
      {
        lp: {
          deposits: async () => ({ items: [EXPIRED], nextCursor: null }),
          prepareDepositCancellation,
          submitDepositCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );
    await user.click(within(await card('Your deposits')).getByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));
    expect(await screen.findByText('The signing window has closed. Try again.')).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitDepositCancellation).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));

    await waitFor(() =>
      expect(submitDepositCancellation).toHaveBeenCalledExactlyOnceWith(EXPIRED.requestId, {
        preparationId: fresh.preparationId,
        signature: SIGNATURE,
      }),
    );
    expect(prepareDepositCancellation).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledOnce();
  });

  it('allows a new recovery preparation when the venue certainly refused before dispatch', async () => {
    const prepareDepositCancellation = vi.fn(async () => RECOVERY);
    const submitDepositCancellation = vi.fn<DexClient['lp']['submitDepositCancellation']>(async () => {
      throw new DomainError('Signing window closed', 'CONFLICT', 'PREPARATION_EXPIRED');
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: FINGERPRINT,
    }));
    const user = desk(
      {
        lp: {
          deposits: async () => ({ items: [EXPIRED], nextCursor: null }),
          prepareDepositCancellation,
          submitDepositCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );
    await user.click(within(await card('Your deposits')).getByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));
    expect(await screen.findByText('Signing window closed')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry recovery' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Recover funds' }));
    expect(await screen.findByRole('button', { name: 'Sign recovery' })).toBeEnabled();
    expect(prepareDepositCancellation).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledOnce();
    submitDepositCancellation.mockResolvedValueOnce({
      ...EXPIRED,
      errorCode: 'LEDGER_REJECTED',
      error: 'Recovery rejected',
    });
    await user.click(screen.getByRole('button', { name: 'Sign recovery' }));
    await waitFor(() => expect(submitDepositCancellation).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: 'Retry recovery' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Recover funds' }));
    expect(await screen.findByRole('button', { name: 'Sign recovery' })).toBeEnabled();
    expect(prepareDepositCancellation).toHaveBeenCalledTimes(3);
    expect(signTransaction).toHaveBeenCalledTimes(2);
  });

  it('recovers a withdrawal through its own routes', async () => {
    const prepareWithdrawalCancellation = vi.fn(() =>
      Promise.resolve({
        ...WITHDRAWAL_PREPARATION,
        action: 'RECOVER' as const,
        recoveryEffects: [],
      }),
    );
    const submitWithdrawalCancellation = vi.fn(() => Promise.resolve(withdrawal({ status: 'RECOVERING' })));
    const user = desk({
      lp: {
        withdrawals: () =>
          Promise.resolve({
            items: [withdrawal({ status: 'EXPIRED', canRecover: true })],
            nextCursor: null,
          }),
        prepareWithdrawalCancellation,
        submitWithdrawalCancellation,
      },
    });

    await user.click(
      await within(await card('Your withdrawals')).findByRole('button', {
        name: 'Recover funds',
      }),
    );
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));

    await waitFor(() => expect(submitWithdrawalCancellation).toHaveBeenCalledTimes(1));
    expect(prepareWithdrawalCancellation).toHaveBeenCalledWith('withdraw-0001');
  });

  it.each(['prepared', 'preparing'] as const)('retires a %s recovery when access disappears', async (phase) => {
    let finish!: (value: typeof RECOVERY) => void;
    const pending = new Promise<typeof RECOVERY>((resolve) => {
      finish = resolve;
    });
    const prepareRecovery = vi.fn(() => (phase === 'prepared' ? Promise.resolve(RECOVERY) : pending));
    const submitRecovery = vi.fn();
    const sign = vi.fn();
    const history = {
      activity: {
        data: { items: [EXPIRED], nextCursor: null },
        loading: false,
        error: undefined,
        reload: vi.fn(),
      },
      recovering: undefined,
      dispatched: vi.fn(),
      recoverySubmissions: {},
      submitRecovery,
      olderCursor: undefined,
      canShowNewer: false,
      showOlder: vi.fn(),
      showNewer: vi.fn(),
    };
    const client = testClient({});
    const wallet = testWallet();
    const show = (openPoolIds: string[]) => (
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
        <LiquidityHistory
          title="Your deposits"
          history={history}
          balances={BALANCES.balances}
          signer={{ sign }}
          openPoolIds={openPoolIds}
          prepareRecovery={prepareRecovery}
          onRecovered={vi.fn()}
        />
      </DexProvider>
    );
    const view = render(show([POOL_ID]));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Recover funds' }));
    if (phase === 'prepared') await screen.findByRole('button', { name: 'Sign recovery' });
    view.rerender(show([]));
    await act(async () => finish(RECOVERY));
    expect(screen.queryByRole('button', { name: 'Sign recovery' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recover funds' })).toBeDisabled();
    expect(sign).not.toHaveBeenCalled();
    expect(submitRecovery).not.toHaveBeenCalled();
  });

  it('offers no recovery once pool access lapses, and signs nothing', async () => {
    const prepareDepositCancellation = vi.fn();
    const prepareWithdrawalCancellation = vi.fn();
    const signTransaction = vi.fn();
    const user = desk(
      {
        onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: {
          access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
        },
        lp: {
          deposits: () => Promise.resolve({ items: [EXPIRED], nextCursor: null }),
          withdrawals: () =>
            Promise.resolve({
              items: [withdrawal({ status: 'EXPIRED', canRecover: true })],
              nextCursor: null,
            }),
          prepareDepositCancellation,
          prepareWithdrawalCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );

    for (const title of ['Your deposits', 'Your withdrawals']) {
      const recover = await within(await card(title)).findByRole('button', {
        name: 'Recover funds',
      });
      expect(recover).toBeDisabled();
      await user.click(recover);
    }
    expect(screen.queryByRole('list', { name: 'What this recovery releases' })).not.toBeInTheDocument();
    expect(prepareDepositCancellation).not.toHaveBeenCalled();
    expect(prepareWithdrawalCancellation).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });
});
