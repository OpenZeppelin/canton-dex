import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DemoRuntime, DexProvider } from '../app/runtime';
import { SwapDesk } from '../features/swap/SwapDesk';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { PoolAccessRequests } from '../features/onboarding/PoolAccessRequests';
import { TraderDashboard } from '../features/dashboard/TraderDashboard';
import { PoolAccess } from '../features/dashboard/PoolAccess';
import { TraderPools } from '../features/pools/TraderPools';
import { TraderPoolPage } from '../features/pools/TraderPoolPage';
import { PoolChooser } from '../features/liquidity/PoolChooser';
import type { PoolAccessRequest } from '../lib/api/types';
import { createFixtureBackend } from '../mocks/client';
import { ACCOUNT_ALICE, ACCOUNT_OPERATOR } from '../mocks/data';
import { createDemoState } from '../mocks/store';
import { keycloakSession, testClient } from './clients';
import { goTo } from './flows';
import { pick } from './listbox';
import { testWallet } from './wallets';
import {
  BALANCES,
  DEPOSIT_PREPARATION,
  DEPOSIT_QUOTE,
  FINGERPRINT,
  onboarded,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARATION,
  QUOTE,
  TRADER,
  WITHDRAWAL_PREPARATION,
  WITHDRAWAL_QUOTE,
  position,
  withoutAccess,
} from './venue-fixtures';

async function readyDemo() {
  const backend = createFixtureBackend({
    state: createDemoState(),
    latencyMs: 0,
  });
  const alice = backend.clientFor(ACCOUNT_ALICE)!;
  const operator = backend.clientFor(ACCOUNT_OPERATOR)!.client;
  const onboarding = await alice.client.onboarding.submitApplication({
    legalName: 'Example trader',
    countryCode: 'AR',
    documentReferences: ['doc://demo/identity'],
  });
  await operator.admin.reviewOnboarding(onboarding.id, {
    decision: 'APPROVED',
    partyHint: 'dex_alice',
    approvedPoolIds: ['pool-usdc-eurc'],
  });
  await alice.demo.onboarding.registerParty(onboarding.id);
  await alice.client.onboarding.mine();
  await alice.client.onboarding.mine();
  const history = await alice.client.onboarding.mine();
  render(
    <DemoRuntime backend={backend}>
      <App />
    </DemoRuntime>,
  );
  const user = userEvent.setup();
  const actAs = async (name: string) => {
    await screen.findByRole('navigation', { name: 'Sections' });
    if (!screen.queryByLabelText('Demo identity')) {
      await user.click(await screen.findByRole('button', { name: 'Account and settings' }));
    }
    await screen.findByLabelText('Demo identity');
    await pick(user, 'Demo identity', new RegExp(`^${name}`));
  };
  return { user, actAs, alice, history };
}

async function requestAccess(user: ReturnType<typeof userEvent.setup>, pool: string) {
  await goTo(user, 'Pools');
  const request = await screen.findByRole('button', {
    name: `Request access to ${pool}`,
  });
  await waitFor(() => expect(request).toBeEnabled());
  await user.click(request);
  const dialog = await screen.findByRole('dialog', { name: 'Request pool access?' });
  await user.click(within(dialog).getByRole('button', { name: 'Request access' }));
}

function accessRow() {
  return within(screen.getByRole('table', { name: 'Pool access requests' }))
    .getByText('CC / USDC')
    .closest('tr')!;
}

describe('pool access requests', () => {
  it('uses catalogue instrument identities on Account overview without opening each pool', async () => {
    const pool = { ...POOL_SUMMARY, name: 'Pool 70932b41-a5bc-49a5-bb4e-6489a6cd5ba3' };
    const get = vi.fn();
    const market = vi.fn();
    const marketPreview = vi.fn();
    const marketSparkline = vi.fn();
    const list = vi.fn(async () => [pool]);
    const client = testClient({
      onboarding: { mine: async () => onboarded() },
      pools: {
        list,
        get,
        market,
        marketPreview,
        marketSparkline,
        access: async () => [{ poolId: POOL_ID, hasAccess: true, request: null }],
      },
      tokens: { balances: async () => BALANCES },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <TraderDashboard onGo={vi.fn()} onOpenActivity={vi.fn()} />
      </DexProvider>,
    );

    const row = (await screen.findByText(pool.name)).closest('li')!;
    expect(within(row).getByText('BT')).toBeInTheDocument();
    expect(within(row).getByText('US')).toBeInTheDocument();
    expect(within(row).queryByText('PO')).not.toBeInTheDocument();
    expect(list).toHaveBeenCalledOnce();
    for (const read of [get, market, marketPreview, marketSparkline]) expect(read).not.toHaveBeenCalled();
  });

  it.each([null, undefined])(
    'keeps a pool readable without inventing token marks when its pair is %s',
    async (instrumentPair) => {
      const pool = { ...POOL_SUMMARY, name: 'Pool 70932b41-a5bc-49a5-bb4e-6489a6cd5ba3', instrumentPair };
      render(
        <DexProvider client={testClient({})} session={keycloakSession(TRADER)} wallet={testWallet()}>
          <PoolAccess pools={[pool]} accessUnavailable={false} onTrade={vi.fn()} />
        </DexProvider>,
      );

      const row = screen.getByText(pool.name).closest('li')!;
      expect(within(row).queryByText('PO')).not.toBeInTheDocument();
      expect(within(row).queryByText('BT')).not.toBeInTheDocument();
      expect(within(row).queryByText('US')).not.toBeInTheDocument();
      expect(within(row).getByText('Active')).toBeInTheDocument();
      await waitFor(() => expect(within(row).getByRole('button', { name: `Trade ${pool.name}` })).toBeEnabled());
    },
  );

  it('preserves the demo registry identities and symbols independently of the pool name', async () => {
    const state = createDemoState();
    const pool = state.pools[0]!;
    pool.name = 'Main market';
    const backend = createFixtureBackend({ state, latencyMs: 0 });
    const alice = backend.clientFor(ACCOUNT_ALICE)!;
    const catalogue = await alice.client.pools.list();
    expect(catalogue[0]?.instrumentPair).toEqual({
      baseInstrumentId: state.instruments.find((instrument) => instrument.id === pool.baseInstrumentId),
      quoteInstrumentId: state.instruments.find((instrument) => instrument.id === pool.quoteInstrumentId),
    });
    render(
      <DexProvider client={alice.client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <PoolAccess pools={catalogue} accessUnavailable={false} onTrade={vi.fn()} />
      </DexProvider>,
    );
    const row = screen.getByText('Main market').closest('li')!;
    expect(within(row).getByText('US')).toBeInTheDocument();
    expect(within(row).getByText('EU')).toBeInTheDocument();
    expect(within(row).queryByText('MA')).not.toBeInTheDocument();
  });

  it('opens another pool after manual operator approval without rewriting onboarding history', async () => {
    const { user, actAs, alice, history } = await readyDemo();
    await requestAccess(user, 'CC / USDC');
    expect(await screen.findByText('Access pending')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request access to CC / USDC' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Trade CC / USDC' })).not.toBeInTheDocument();

    await actAs('Venue Operations');
    await goTo(user, 'Pool access');
    await screen.findByRole('table', { name: 'Pool access requests' });
    await user.click(within(accessRow()).getByRole('button', { name: 'Approve' }));
    await screen.findByText('No active requests');
    await user.click(screen.getByRole('tab', { name: 'History' }));
    expect(await within(accessRow()).findByText('Approved')).toBeInTheDocument();

    await actAs('Alice Carter');
    await goTo(user, 'Portfolio');
    await user.click(await screen.findByRole('button', { name: 'Trade CC / USDC' }));
    expect(await screen.findByLabelText('Pool')).toHaveTextContent('CC / USDC');
    expect(await alice.client.onboarding.mine()).toEqual(history);
  });

  it('shows rejection and lets the trader submit a new request', async () => {
    const { user, actAs } = await readyDemo();
    await requestAccess(user, 'CC / USDC');
    await screen.findByText('Access pending');
    await actAs('Venue Operations');
    await goTo(user, 'Pool access');
    await screen.findByRole('table', { name: 'Pool access requests' });
    await user.click(within(accessRow()).getByRole('button', { name: 'Reject' }));
    await screen.findByText('No active requests');
    await user.click(screen.getByRole('tab', { name: 'History' }));
    await within(accessRow()).findByText('Rejected');
    await actAs('Alice Carter');
    await goTo(user, 'Pools');
    expect(await screen.findByText('Request rejected')).toBeInTheDocument();
    await requestAccess(user, 'CC / USDC');
    expect(await screen.findByText('Access pending')).toBeInTheDocument();
    expect(screen.queryByText('Request rejected')).not.toBeInTheDocument();
    await goTo(user, 'Trade');
    expect(await screen.findByLabelText('Pool')).toHaveTextContent('USDC / EURC');
  });

  it('keeps the catalogue readable but prevents acting on stale permissions after a failed refresh', async () => {
    const access = vi.fn().mockResolvedValue([{ poolId: POOL_ID, hasAccess: true, request: null }]);
    const onGo = vi.fn();
    const client = testClient({
      onboarding: { mine: () => Promise.resolve(onboarded()) },
      pools: { list: () => Promise.resolve([POOL_SUMMARY]), access },
      tokens: { balances: () => Promise.resolve(BALANCES) },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <TraderDashboard onGo={onGo} onOpenActivity={vi.fn()} />
      </DexProvider>,
    );
    const trade = await screen.findByRole('button', {
      name: 'Trade BTC / USDC',
    });
    await waitFor(() => expect(trade).toBeEnabled());
    access.mockRejectedValue(new Error('Access service unavailable'));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(await screen.findByText('Access service unavailable')).toBeInTheDocument();
    expect(screen.getByText('BTC / USDC')).toBeInTheDocument();
    expect(trade).toBeDisabled();
    expect(trade).toHaveAccessibleDescription('Active Pool access could not be checked.');
    expect(onGo).not.toHaveBeenCalled();

    access.mockResolvedValue([{ poolId: POOL_ID, hasAccess: false, request: null }]);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No pool access yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Trade BTC / USDC' })).not.toBeInTheDocument();
  });
});

describe('current access in trader desks', () => {
  it.each([
    { Screen: SwapDesk, amount: 'Amount in (BTC)' },
    { Screen: LiquidityDesk, amount: 'Deposit BTC' },
  ])('opens $amount from a later grant without changing onboarding', async ({ Screen, amount }) => {
    let granted = false;
    const mine = vi.fn().mockResolvedValue(withoutAccess());
    const client = testClient({
      activity: async () => ({ items: [], nextCursor: null }),
      onboarding: { mine },
      pools: {
        list: () => Promise.resolve([POOL_SUMMARY]),
        get: () => Promise.resolve(POOL),
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: granted, request: null }]),
      },
      tokens: { balances: () => Promise.resolve(BALANCES) },
      swaps: {
        activity: () => Promise.resolve({ items: [], nextCursor: null }),
      },
      lp: {
        positions: () => Promise.resolve({ items: [], asOfOffset: 1 }),
        deposits: () => Promise.resolve({ items: [], nextCursor: null }),
        withdrawals: () => Promise.resolve({ items: [], nextCursor: null }),
      },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <Screen onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    await screen.findByText('No pools are open to you');
    const historical = await client.onboarding.mine();
    granted = true;
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    if (Screen === LiquidityDesk) {
      await userEvent.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
      await userEvent.click(
        await screen.findByRole('button', {
          name: `Choose pool · ${POOL.name}`,
        }),
      );
    }
    expect(await screen.findByLabelText(amount)).toBeInTheDocument();
    if (Screen === LiquidityDesk) {
      expect(screen.getByRole('heading', { name: 'Selected pool' }).closest('[data-slot="card"]')).toHaveTextContent(
        'BTC / USDC',
      );
    } else expect(screen.getByLabelText('Pool')).toHaveTextContent('BTC / USDC');
    expect(await client.onboarding.mine()).toEqual(historical);
  });
});

describe('pool access failures', () => {
  it('reports a failed request without claiming operator review has started', async () => {
    const requestAccess = vi.fn().mockRejectedValue(new Error('Request could not be saved'));
    const onboarding = vi
      .fn()
      .mockRejectedValueOnce(new Error('Onboarding unavailable'))
      .mockResolvedValue(onboarded());
    const client = testClient({
      onboarding: { mine: onboarding },
      pools: {
        list: () => Promise.resolve([POOL_SUMMARY]),
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
        requestAccess,
      },
      tokens: { balances: () => Promise.resolve(BALANCES) },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)}>
        <TraderPools onOpenPool={() => {}} onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    const user = userEvent.setup();
    const request = await screen.findByRole('button', {
      name: 'Request access to BTC / USDC',
    });
    expect(await screen.findByText('Onboarding unavailable')).toBeInTheDocument();
    expect(request).toBeDisabled();
    expect(requestAccess).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(request).toBeEnabled());
    expect(onboarding).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Onboarding unavailable')).not.toBeInTheDocument();
    await user.click(request);
    const dialog = await screen.findByRole('dialog', { name: 'Request pool access?' });
    expect(requestAccess).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Request access' }));
    expect(await within(dialog).findByText('Request could not be saved')).toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
    expect(screen.queryByText('Access pending')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Request access' })).toBeEnabled();
    expect(requestAccess).toHaveBeenCalledOnce();
    expect(requestAccess).toHaveBeenCalledWith(POOL_ID);
  });

  it('keeps a failed operator approval pending and offers another attempt', async () => {
    const decideAccessRequest = vi.fn().mockRejectedValue(new Error('Ledger unavailable'));
    const client = testClient({
      pools: { list: () => Promise.resolve([POOL_SUMMARY]) },
      governance: {
        listAccessRequests: () =>
          Promise.resolve([
            {
              id: 'access-1',
              poolId: POOL_ID,
              trader: TRADER.partyId!,
              displayName: TRADER.displayName,
              status: 'PENDING',
              createdAt: '2026-10-07T12:00:00Z',
              updatedAt: '2026-10-07T12:00:00Z',
            },
          ]),
        decideAccessRequest,
      },
    });
    render(
      <DexProvider client={client} session={keycloakSession({ ...TRADER, role: 'OPERATOR' })}>
        <PoolAccessRequests />
      </DexProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Ledger unavailable')).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.queryByText('Approved')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
  });
});

describe('pool access confirmation across trader screens', () => {
  it.each(['catalogue card', 'pool page', 'position pool chooser'] as const)(
    'waits for confirmation from the %s before requesting the selected pool',
    async (surface) => {
      const saved: PoolAccessRequest = {
        id: 'pool-access-0001',
        poolId: POOL_ID,
        trader: TRADER.partyId!,
        displayName: TRADER.displayName,
        status: 'PENDING',
        createdAt: '2026-10-10T12:00:00Z',
        updatedAt: '2026-10-10T12:00:00Z',
      };
      let requested = false;
      const requestAccess = vi.fn(async () => {
        requested = true;
        return saved;
      });
      const access = vi.fn(async () => [{ poolId: POOL_ID, hasAccess: false, request: requested ? saved : null }]);
      const reload = vi.fn();
      const client = testClient({
        onboarding: { mine: async () => onboarded() },
        pools: { list: async () => [POOL_SUMMARY], get: async () => POOL, access, requestAccess },
      });
      render(
        <DexProvider client={client} session={keycloakSession(TRADER)}>
          {surface === 'catalogue card' ? (
            <TraderPools onOpenPool={vi.fn()} onGoToOnboarding={vi.fn()} />
          ) : surface === 'pool page' ? (
            <TraderPoolPage poolId={POOL_ID} onBack={vi.fn()} onSwap={vi.fn()} onGoToOnboarding={vi.fn()} />
          ) : (
            <PoolChooser
              catalogue={{ data: [POOL_SUMMARY], loading: false, error: undefined, reload: vi.fn() }}
              access={{
                data: [{ poolId: POOL_ID, hasAccess: false, request: null }],
                loading: false,
                error: undefined,
                reload,
              }}
              onboardingComplete
              onSelect={vi.fn()}
              onGoToOnboarding={vi.fn()}
            />
          )}
        </DexProvider>,
      );
      const user = userEvent.setup();
      const trigger = await screen.findByRole('button', { name: /^Request access/ });
      await waitFor(() => expect(trigger).toBeEnabled());
      await user.click(trigger);
      const cancelled = await screen.findByRole('dialog', { name: 'Request pool access?' });
      expect(cancelled).toHaveAccessibleDescription(expect.stringContaining(POOL.name));
      expect(requestAccess).not.toHaveBeenCalled();
      await user.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(requestAccess).not.toHaveBeenCalled();
      await user.click(trigger);
      const confirmed = await screen.findByRole('dialog', { name: 'Request pool access?' });
      await user.click(within(confirmed).getByRole('button', { name: 'Request access' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(requestAccess).toHaveBeenCalledOnce();
      expect(requestAccess).toHaveBeenCalledWith(POOL_ID);
      if (surface === 'position pool chooser') expect(reload).toHaveBeenCalledOnce();
      else {
        await screen.findByText('Access pending');
        expect(access).toHaveBeenCalledTimes(2);
      }
    },
  );
});

describe.each([
  {
    Screen: SwapDesk,
    name: 'swap',
    amount: 'Amount in (BTC)',
    submit: 'Request swap',
  },
  {
    Screen: LiquidityDesk,
    name: 'deposit',
    amount: 'Deposit BTC',
    submit: 'Request deposit',
  },
  {
    Screen: LiquidityDesk,
    name: 'withdrawal',
    amount: 'LP to remove',
    submit: 'Request withdrawal',
  },
])('a temporary access-read failure during a $name', ({ Screen, name, amount, submit }) => {
  function fixture(phase?: 'prepare' | 'sign') {
    const access = vi.fn().mockResolvedValue([{ poolId: POOL_ID, hasAccess: true, request: null }]);
    let finish: () => void = () => {};
    const blocked = <T,>(value: T) =>
      phase === 'prepare'
        ? new Promise<T>((resolve) => {
            finish = () => resolve(value);
          })
        : Promise.resolve(value);
    const preparedSwap = vi.fn(() => blocked(PREPARATION));
    const preparedDeposit = vi.fn(() => blocked(DEPOSIT_PREPARATION));
    const preparedWithdrawal = vi.fn(() => blocked(WITHDRAWAL_PREPARATION));
    const signature = { signature: 'signature', fingerprint: FINGERPRINT };
    const signTransaction = vi.fn(() =>
      phase === 'sign'
        ? new Promise<typeof signature>((resolve) => {
            finish = () => resolve(signature);
          })
        : Promise.resolve(signature),
    );
    const submitSwap = vi.fn();
    const submitDeposit = vi.fn();
    const submitWithdrawal = vi.fn();
    const client = testClient({
      activity: async () => ({ items: [], nextCursor: null }),
      onboarding: { mine: () => Promise.resolve(onboarded()) },
      pools: {
        access,
        list: () => Promise.resolve([POOL_SUMMARY]),
        get: () => Promise.resolve(POOL),
      },
      tokens: { balances: () => Promise.resolve(BALANCES) },
      swaps: {
        activity: () => Promise.resolve({ items: [], nextCursor: null }),
        quote: () => Promise.resolve(QUOTE),
        prepare: preparedSwap,
        submit: submitSwap,
      },
      lp: {
        positions: () =>
          Promise.resolve({
            items: name === 'withdrawal' ? [position()] : [],
            asOfOffset: 1,
          }),
        deposits: () => Promise.resolve({ items: [], nextCursor: null }),
        withdrawals: () => Promise.resolve({ items: [], nextCursor: null }),
        quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
        prepareDeposit: preparedDeposit,
        submitDeposit,
        quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
        prepareWithdrawal: preparedWithdrawal,
        submitWithdrawal,
      },
    });
    const wallet = testWallet({
      connect: () => Promise.resolve(),
      signTransaction,
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
        <Screen onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    return {
      access,
      finish: () => finish(),
      prepare: name === 'swap' ? preparedSwap : name === 'deposit' ? preparedDeposit : preparedWithdrawal,
      signTransaction,
      submitSwap,
      submitDeposit,
      submitWithdrawal,
    };
  }

  const controls = () =>
    name === 'withdrawal'
      ? within(screen.getByRole('heading', { name: 'Amounts' }).closest<HTMLElement>('[data-slot="card"]')!)
      : screen;

  async function openTicket(user: ReturnType<typeof userEvent.setup>) {
    if (name === 'deposit') {
      await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
      await user.click(
        await screen.findByRole('button', {
          name: `Choose pool · ${POOL.name}`,
        }),
      );
    } else if (name === 'withdrawal') {
      await user.click(
        await screen.findByRole('button', {
          name: 'Manage position · BTC / USDC',
        }),
      );
      await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    }
  }

  const quoteLabel = name === 'swap' ? 'Get a quote' : name === 'deposit' ? 'Review deposit' : 'Review withdrawal';

  it('keeps the draft through failure and recovery while preventing new quotes', async () => {
    const { access } = fixture();
    const user = userEvent.setup();
    await openTicket(user);
    await user.type(await screen.findByLabelText(amount), '0.03');
    access.mockRejectedValue(new Error('Access service unavailable'));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await screen.findByText('Access service unavailable');
    expect(screen.getByLabelText(amount)).toHaveValue('0.03');
    expect(controls().getByRole('button', { name: quoteLabel })).toBeDisabled();
    access.mockResolvedValue([{ poolId: POOL_ID, hasAccess: true, request: null }]);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(controls().getByRole('button', { name: quoteLabel })).toBeEnabled());
    expect(screen.getByLabelText(amount)).toHaveValue('0.03');
  });

  it.each(['prepare', 'sign'] as const)(
    'stops a pending %s continuation when access cannot be checked',
    async (phase) => {
      const state = fixture(phase);
      const user = userEvent.setup();
      await openTicket(user);
      await user.type(await screen.findByLabelText(amount), '0.05');
      if (name === 'deposit') expect(screen.getByLabelText('Deposit USDC')).toHaveValue('3000');
      await user.click(controls().getByRole('button', { name: quoteLabel }));
      await user.click(await screen.findByRole('button', { name: submit }));
      await waitFor(() => expect(phase === 'prepare' ? state.prepare : state.signTransaction).toHaveBeenCalledOnce());
      state.access.mockRejectedValue(new Error('Access service unavailable'));
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await screen.findByText('Access service unavailable');
      await act(async () => state.finish());
      if (name !== 'swap') {
        expect(screen.getByRole('button', { name: submit })).toBeDisabled();
        await user.click(
          screen.getByRole('button', {
            name: name === 'deposit' ? 'Edit amounts' : 'Edit amount',
          }),
        );
      }
      expect(screen.getByLabelText(amount)).toHaveValue('0.05');
      expect(
        screen.getByRole('button', {
          name: name === 'swap' ? submit : quoteLabel,
        }),
      ).toBeDisabled();
      if (phase === 'prepare') expect(state.signTransaction).not.toHaveBeenCalled();
      expect(state.submitSwap).not.toHaveBeenCalled();
      expect(state.submitDeposit).not.toHaveBeenCalled();
      expect(state.submitWithdrawal).not.toHaveBeenCalled();
    },
  );
});
