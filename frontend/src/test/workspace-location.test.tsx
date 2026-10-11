import { fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { useNotificationPublish, type NotificationDestination } from '../app/notifications';
import { DemoRuntime, DexProvider } from '../app/runtime';
import { testWallet } from './wallets';
import { sectionOf, useWorkspaceLocation } from '../app/workspaceLocation';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { accessStep } from '../lib/api/ledger-steps';
import type { Profile } from '../lib/api/types';
import { createFixtureBackend } from '../mocks/client';
import { seededDemoState } from '../mocks/store';
import { keycloakSession, testClient } from './clients';
import { pick } from './listbox';
import { BALANCES, FAUCET_AVAILABLE, onboarded, POOL, POOL_ID, POOL_SUMMARY, TRADER, swap } from './venue-fixtures';
import { goTo } from './flows';

const SECOND_POOL = { ...POOL, poolId: 'second-pool', name: 'Second pool' };
const storageKey = (profile: Profile) => `dex:workspace:keycloak:${profile.accountId}:${profile.role}`;

function venue(bothPools = true) {
  const onboarding = onboarded();
  if (bothPools) {
    onboarding.review!.approvedPoolIds.push(SECOND_POOL.poolId);
    onboarding.ledgerSteps.push({
      ...onboarding.ledgerSteps[1]!,
      key: accessStep(SECOND_POOL.poolId),
    });
  }
  const get = vi.fn().mockImplementation((poolId: string) => Promise.resolve(poolId === POOL_ID ? POOL : SECOND_POOL));
  const client = testClient({
    onboarding: { mine: () => Promise.resolve(onboarding) },
    activity: () => Promise.resolve({ items: [], nextCursor: null }),
    pools: {
      access: () =>
        Promise.resolve(
          [POOL_ID, ...(bothPools ? [SECOND_POOL.poolId] : [])].map((poolId) => ({
            poolId,
            hasAccess: true,
            request: null,
          })),
        ),
      list: () => Promise.resolve([POOL_SUMMARY, { ...POOL_SUMMARY, ...SECOND_POOL }]),
      get,
    },
    tokens: {
      balances: () => Promise.resolve(BALANCES),
      faucetStatus: () =>
        Promise.resolve({
          ...FAUCET_AVAILABLE,
          status: 'COMPLETED',
          updateId: null,
          error: null,
          errorCode: null,
        }),
    },
    swaps: { activity: () => Promise.resolve({ items: [], nextCursor: null }) },
    lp: {
      positions: () => Promise.resolve({ items: [], asOfOffset: 1 }),
      deposits: () => Promise.resolve({ items: [], nextCursor: null }),
      withdrawals: () => Promise.resolve({ items: [], nextCursor: null }),
    },
  });
  const show = (profile = TRADER) => (
    <DexProvider client={client} session={keycloakSession(profile)} wallet={testWallet()}>
      <App />
    </DexProvider>
  );
  return { show, get, client };
}

async function navigate(user: ReturnType<typeof userEvent.setup>, name: string) {
  await goTo(user, name);
}

async function amountForm(user: ReturnType<typeof userEvent.setup>, amount: string, poolName = POOL.name) {
  if (amount === 'Deposit BTC' && !screen.queryByLabelText(amount)) {
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    await user.click(await screen.findByRole('button', { name: `Choose pool · ${poolName}` }));
  }
  return screen.findByLabelText(amount);
}

async function selectPool(user: ReturnType<typeof userEvent.setup>, amount: string, poolName: string) {
  if (amount === 'Deposit BTC') {
    await amountForm(user, amount, poolName);
  } else {
    await amountForm(user, amount);
    await pick(user, 'Pool', poolName);
  }
}

async function backPositions(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('button', { name: 'Positions' }),
  );
}

function RequestNotice({ destination }: { destination: NotificationDestination }) {
  const publish = useNotificationPublish();
  return (
    <button onClick={() => publish([{ id: 'request-update', title: 'Request updated', destination }])}>
      Publish request update
    </button>
  );
}

afterEach(() => vi.restoreAllMocks());

describe('workspace location after a reload', () => {
  it('restores a pool detail and returns to the same catalogue filters', async () => {
    const { show, get } = venue();
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, 'Pools');
    await user.type(await screen.findByRole('searchbox', { name: 'Search pools' }), 'Second');
    await user.click(screen.getByRole('button', { name: 'Accessible pools' }));
    await user.click(await screen.findByRole('button', { name: `View pool ${SECOND_POOL.name}` }));
    expect(await screen.findByRole('heading', { name: SECOND_POOL.name, level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Sections' })).getByRole('button', { name: 'Pools' }),
    ).toHaveAttribute('aria-current', 'page');
    expect(sectionOf({ name: 'trader-pool', poolId: SECOND_POOL.poolId })).toBe('trader-pools');
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!)).toEqual({
      name: 'trader-pool',
      poolId: SECOND_POOL.poolId,
      search: 'Second',
      yours: true,
    });

    first.unmount();
    get.mockClear();
    render(show());
    expect(await screen.findByRole('heading', { name: SECOND_POOL.name, level: 1 })).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith(SECOND_POOL.poolId, { signal: expect.any(AbortSignal) });
    expect(get.mock.calls.every(([poolId]) => poolId === SECOND_POOL.poolId)).toBe(true);
    await user.click(within(screen.getByRole('main')).getByRole('button', { name: 'Pools' }));
    expect(await screen.findByRole('searchbox', { name: 'Search pools' })).toHaveValue('Second');
    expect(screen.getByRole('button', { name: 'Accessible pools' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: `View pool ${SECOND_POOL.name}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `View pool ${POOL.name}` })).not.toBeInTheDocument();
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!)).toEqual({
      name: 'trader-pools',
      search: 'Second',
      yours: true,
    });
    await user.click(screen.getByRole('button', { name: `View pool ${SECOND_POOL.name}` }));
    await screen.findByRole('heading', { name: SECOND_POOL.name, level: 1 });
    await navigate(user, 'Pools');
    expect(await screen.findByRole('searchbox', { name: 'Search pools' })).toHaveValue('Second');
    expect(screen.getByRole('button', { name: 'Accessible pools' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: `View pool ${SECOND_POOL.name}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `View pool ${POOL.name}` })).not.toBeInTheDocument();
  });

  it.each([
    { entry: 'catalogue', action: 'Trade', route: 'trader-swap', amount: 'Amount in (BTC)' },
    { entry: 'catalogue', action: 'Create position', route: 'trader-liquidity', amount: 'Deposit BTC' },
    { entry: 'restored detail', action: 'Trade', route: 'trader-swap', amount: 'Amount in (BTC)' },
    { entry: 'restored detail', action: 'Create position', route: 'trader-liquidity', amount: 'Deposit BTC' },
  ] as const)('opens $action for the exact pool from $entry', async ({ entry, action, route, amount }) => {
    const { show, get } = venue();
    const user = userEvent.setup();
    if (entry === 'restored detail') {
      window.sessionStorage.setItem(
        storageKey(TRADER),
        JSON.stringify({ name: 'trader-pool', poolId: SECOND_POOL.poolId }),
      );
    }
    render(show());
    if (entry === 'catalogue') {
      await navigate(user, 'Pools');
      const catalogue = within(screen.getByRole('main'));
      expect(catalogue.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
      expect(catalogue.queryByRole('button', { name: 'Create position' })).not.toBeInTheDocument();
      await user.click(await catalogue.findByRole('button', { name: `View pool ${SECOND_POOL.name}` }));
    }
    await screen.findByRole('heading', { name: SECOND_POOL.name, level: 1 });
    const access = await screen.findByRole('complementary', { name: 'Pool access' });
    const control = await within(access).findByRole('button', { name: action });
    await waitFor(() => expect(control).toBeEnabled());
    get.mockClear();
    await user.click(control);
    expect(await screen.findByLabelText(amount)).toHaveValue('');
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!)).toMatchObject({
      name: route,
      poolId: SECOND_POOL.poolId,
    });
    expect(get).toHaveBeenCalledWith(SECOND_POOL.poolId, { signal: expect.any(AbortSignal) });
    expect(get.mock.calls.every(([poolId]) => poolId === SECOND_POOL.poolId)).toBe(true);
    if (action === 'Trade') {
      expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
    } else {
      expect(screen.getByRole('button', { name: 'Change pool' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Choose a pool' })).not.toBeInTheDocument();
    }
  });

  it('rejects a trader pool detail saved in an authority workspace before reading the pool', async () => {
    const { show, get, client } = venue();
    const authority: Profile = {
      ...TRADER,
      accountId: 'acc-dvv',
      role: 'DVV',
      partyId: POOL.settings.dvv,
    };
    client.governance.status = () =>
      Promise.resolve({ activeOperator: 'operator::test', operating: false, candidates: [], traders: [], pools: [] });
    client.governance.listPoolProposals = () => Promise.resolve([]);
    window.sessionStorage.setItem(
      storageKey(authority),
      JSON.stringify({ name: 'trader-pool', poolId: SECOND_POOL.poolId }),
    );
    render(show(authority));
    expect(await screen.findByRole('heading', { name: 'New pool proposals', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: SECOND_POOL.name, level: 1 })).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });

  it('returns malformed pool detail identities to the filtered catalogue', () => {
    for (const poolId of [undefined, null, '', '   ', 42]) {
      window.sessionStorage.setItem(
        storageKey(TRADER),
        JSON.stringify({ name: 'trader-pool', poolId, search: 'Second', yours: true }),
      );
      const location = renderHook(() => useWorkspaceLocation(keycloakSession(TRADER)));
      expect(location.result.current.requested).toEqual({ name: 'trader-pools', search: 'Second', yours: true });
      location.unmount();
    }
  });

  it('restores typed catalogue filters and discards invalid filter values on lists and details', () => {
    for (const [saved, expected] of [
      [
        { name: 'trader-pools', search: 'Second', yours: false },
        { name: 'trader-pools', search: 'Second', yours: false },
      ],
      [
        { name: 'trader-pool', poolId: SECOND_POOL.poolId, search: 'Second', yours: true },
        { name: 'trader-pool', poolId: SECOND_POOL.poolId, search: 'Second', yours: true },
      ],
      [{ name: 'trader-pools', search: ['Second'], yours: 'true' }, { name: 'trader-pools' }],
      [
        { name: 'trader-pool', poolId: SECOND_POOL.poolId, search: 42, yours: 1 },
        { name: 'trader-pool', poolId: SECOND_POOL.poolId },
      ],
    ] as const) {
      window.sessionStorage.setItem(storageKey(TRADER), JSON.stringify(saved));
      const location = renderHook(() => useWorkspaceLocation(keycloakSession(TRADER)));
      expect(location.result.current.requested).toEqual(expected);
      location.unmount();
    }
  });

  it('keeps Trade pool selection and its live draft on same-section navigation, then discards the draft on reload', async () => {
    const { show } = venue();
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, 'Trade');
    await selectPool(user, 'Amount in (BTC)', SECOND_POOL.name);
    await user.type(screen.getByLabelText('Amount in (BTC)'), '0.05');
    await navigate(user, 'Trade');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(screen.queryByRole('heading', { name: 'Your swaps' })).not.toBeInTheDocument();
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!)).toEqual({
      name: 'trader-swap',
      poolId: SECOND_POOL.poolId,
    });
    first.unmount();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(show());
    await screen.findByLabelText('Amount in (BTC)');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('');
    expect(scroll).not.toHaveBeenCalledWith({ block: 'start' });
  });

  it.each([
    { activity: 'swaps', tab: 'Swaps', history: 'Your swaps' },
    { activity: 'deposits', tab: 'Deposits', history: 'Your deposits' },
  ])(
    'restores Positions $activity history after same-section navigation and reload without restoring a draft',
    async ({ activity, tab, history }) => {
      const { show } = venue();
      const user = userEvent.setup();
      const first = render(show());
      await navigate(user, 'Positions');
      await selectPool(user, 'Deposit BTC', SECOND_POOL.name);
      await user.type(screen.getByLabelText('Deposit BTC'), '0.05');
      await backPositions(user);
      await user.click(screen.getByRole('tab', { name: 'Activity' }));
      await user.click(screen.getByRole('tab', { name: tab }));
      await navigate(user, 'Positions');
      expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
      expect(screen.getByRole('heading', { name: history })).toBeInTheDocument();
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!);
      expect(saved).toMatchObject({
        name: 'trader-liquidity',
        poolId: SECOND_POOL.poolId,
        requests: true,
      });
      expect(saved.activity ?? 'swaps').toBe(activity);
      first.unmount();
      const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
      render(show());
      await screen.findByRole('heading', { name: history });
      expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
      expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
      const restored = scroll.mock.contexts.find(
        (element: unknown) =>
          element instanceof Element && element.contains(screen.getByRole('heading', { name: history })),
      );
      expect(restored).toBeInstanceOf(HTMLElement);
      vi.spyOn(restored as HTMLElement, 'getBoundingClientRect').mockReturnValue({ top: 1000 } as DOMRect);
      fireEvent.scroll(screen.getByRole('main').parentElement!);
      expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(true);
      await user.click(screen.getByRole('tab', { name: 'Positions' }));
      expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(false);
      expect(
        scroll.mock.calls.filter(([options]) => typeof options === 'object' && options?.block === 'start'),
      ).toHaveLength(1);
    },
  );

  it.each([
    { name: 'history', requests: true, requestId: undefined },
    { name: 'selected request', requests: undefined, requestId: 'legacy-swap-request' },
  ])('restores legacy Trade $name in Positions swap activity', async ({ requests, requestId }) => {
    const { show, client } = venue();
    const get = vi.fn().mockResolvedValue(swap({ swapId: requestId ?? 'swap-0001', status: 'WITHDRAWN' }));
    client.swaps.get = get;
    window.sessionStorage.setItem(
      storageKey(TRADER),
      JSON.stringify({
        name: 'trader-swap',
        poolId: SECOND_POOL.poolId,
        requests,
        requestId,
      }),
    );
    render(show());
    if (requestId) {
      expect(within(await screen.findByRole('dialog')).getByText(requestId)).toBeInTheDocument();
      expect(get).toHaveBeenCalledWith(requestId, { signal: expect.any(AbortSignal) });
      await userEvent.setup().keyboard('{Escape}');
    } else {
      expect(get).not.toHaveBeenCalled();
    }
    expect(await screen.findByRole('heading', { name: 'Positions', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Swaps' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('heading', { name: 'Your swaps' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Amount in (BTC)')).not.toBeInTheDocument();
  });

  it.each(['deposits', 'creation draft'])('opens a swap activity notification from Positions %s', async (context) => {
    const { client } = venue();
    client.swaps.activity = () =>
      Promise.resolve({
        items: [swap({ status: 'SETTLED', amountOut: '2950' })],
        nextCursor: null,
      });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
        <App />
        <RequestNotice destination="swap-activity" />
      </DexProvider>,
    );
    const user = userEvent.setup();
    await navigate(user, 'Positions');
    if (context === 'creation draft') {
      await amountForm(user, 'Deposit BTC');
      await user.type(screen.getByLabelText('Deposit BTC'), '0.04');
    } else {
      await user.click(screen.getByRole('tab', { name: 'Activity' }));
      await user.click(screen.getByRole('tab', { name: 'Deposits' }));
      expect(await screen.findByRole('heading', { name: 'Your deposits' })).toBeInTheDocument();
    }
    await user.click(screen.getByRole('button', { name: 'Publish request update' }));
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    const notifications = screen.getByRole('dialog', { name: 'Notifications' });
    await user.click(within(notifications).getByRole('button', { name: 'View: Request updated' }));
    expect(await screen.findByRole('heading', { name: 'Your swaps' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Swaps' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByRole('table', { name: 'Your swaps' })).toHaveTextContent('Settled');
    expect(screen.queryByRole('navigation', { name: 'Breadcrumb' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!)).toMatchObject({
      name: 'trader-liquidity',
      requests: true,
      activity: 'swaps',
    });
  });

  it.each([
    { section: 'Trade', destination: 'trader-swap', amount: 'Amount in (BTC)' },
    {
      section: 'Positions',
      destination: 'trader-liquidity',
      amount: 'Deposit BTC',
    },
  ] as const)(
    'keeps $section pool selection after opening a same-section notification and reloading',
    async ({ section, destination, amount }) => {
      const { client } = venue();
      const show = () => (
        <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
          <App />
          <RequestNotice destination={destination} />
        </DexProvider>
      );
      const user = userEvent.setup();
      const first = render(show());
      await navigate(user, section);
      await selectPool(user, amount, SECOND_POOL.name);
      if (section === 'Positions') await backPositions(user);
      await user.click(screen.getByRole('button', { name: 'Publish request update' }));
      await user.click(screen.getByRole('button', { name: /^Notifications/ }));
      const panel = screen.getByRole('dialog', { name: 'Notifications' });
      await user.click(within(panel).getByRole('button', { name: 'View: Request updated' }));
      expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
      if (section === 'Trade') expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
      else expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).poolId).toBe(SECOND_POOL.poolId);
      first.unmount();
      render(show());
      if (section === 'Trade') {
        await amountForm(user, amount);
        expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
      } else {
        expect(await screen.findByRole('heading', { name: 'Positions', level: 1 })).toBeInTheDocument();
        expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).poolId).toBe(SECOND_POOL.poolId);
      }
    },
  );

  it('returns a creation draft to Positions after a reload and starts a new choice without restoring amounts', async () => {
    const { show } = venue();
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, 'Positions');
    await amountForm(user, 'Deposit BTC', SECOND_POOL.name);
    await user.type(screen.getByLabelText('Deposit BTC'), '0.05');
    expect(screen.queryByRole('dialog', { name: 'Manage liquidity' })).not.toBeInTheDocument();
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).poolId).toBe(SECOND_POOL.poolId);
    first.unmount();
    render(show());
    expect(await screen.findByRole('heading', { name: 'Positions', level: 1 })).toBeInTheDocument();
    expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
    await user.click((await screen.findAllByRole('button', { name: 'Create position' }))[0]!);
    expect(await screen.findByRole('heading', { name: 'Choose a pool' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `Choose pool · ${SECOND_POOL.name}` }));
    expect(await screen.findByLabelText('Deposit BTC')).toHaveValue('');
  });

  it('keeps two traders locations separate when they switch accounts', async () => {
    const { show } = venue();
    const other = {
      ...TRADER,
      accountId: 'other-trader',
      displayName: 'Other trader',
    };
    const user = userEvent.setup();
    const view = render(show());
    await navigate(user, 'Trade');
    await screen.findByLabelText('Amount in (BTC)');
    view.rerender(show(other));
    expect(await screen.findByRole('heading', { name: 'Account overview' })).toBeInTheDocument();
    await navigate(user, 'Positions');
    await amountForm(user, 'Deposit BTC');
    view.rerender(show());
    expect(await screen.findByLabelText('Amount in (BTC)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Deposit BTC')).not.toBeInTheDocument();
  });

  it('ignores a saved operator screen for a trader and a pool whose access was removed', async () => {
    const { show, get } = venue(false);
    window.sessionStorage.setItem(storageKey(TRADER), JSON.stringify({ name: 'operator-settlement' }));
    const first = render(show());
    expect(await screen.findByRole('heading', { name: 'Trade', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Settlement' })).not.toBeInTheDocument();
    first.unmount();
    window.sessionStorage.setItem(
      storageKey(TRADER),
      JSON.stringify({ name: 'trader-swap', poolId: SECOND_POOL.poolId }),
    );
    render(show());
    await screen.findByLabelText('Amount in (BTC)');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(POOL.name);
    expect(get.mock.calls.every(([poolId]) => poolId === POOL_ID)).toBe(true);
  });

  it('falls back from malformed storage and still navigates when storage is unavailable', async () => {
    const { show } = venue();
    window.sessionStorage.setItem(storageKey(TRADER), '{broken');
    render(show());
    expect(await screen.findByRole('heading', { name: 'Account overview' })).toBeInTheDocument();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage denied');
    });
    await navigate(userEvent.setup(), 'Trade');
    expect(await screen.findByLabelText('Amount in (BTC)')).toBeInTheDocument();
  });

  it('restores request history after a failed account read is retried', async () => {
    const { client } = venue();
    client.onboarding.mine = vi
      .fn()
      .mockRejectedValueOnce(new Error('Account unavailable'))
      .mockResolvedValue(onboarded());
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)}>
        <LiquidityDesk restoreRequests initialActivity="swaps" onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    await screen.findByText('Account unavailable');
    expect(scroll).not.toHaveBeenCalledWith({ block: 'start' });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('heading', { name: 'Your swaps' });
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
  });

  it('keeps Positions swap history selected when scrolling to the bottom of the desktop scroller', async () => {
    const { show } = venue();
    render(show());
    const user = userEvent.setup();
    await navigate(user, 'Positions');
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    await screen.findByRole('heading', { name: 'Your swaps' });
    const requests = screen.getByRole('region', { name: 'Request history' });
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({
      top: 400,
      bottom: 550,
    } as DOMRect);
    const scroller = screen.getByRole('main').parentElement!;
    Object.defineProperties(scroller, {
      clientHeight: { value: 600 },
      scrollHeight: { value: 1000 },
      scrollTop: { value: 400 },
    });
    fireEvent.scroll(scroller);
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(true);
  });

  it('keeps Positions swap history selected when the compact layout scrolls the document', async () => {
    const { show } = venue();
    render(show());
    const user = userEvent.setup();
    await navigate(user, 'Positions');
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    await screen.findByRole('heading', { name: 'Your swaps' });
    const requests = screen.getByRole('region', { name: 'Request history' });
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 500,
    } as DOMRect);
    vi.spyOn(document.documentElement, 'getBoundingClientRect').mockReturnValue({ top: -500 } as DOMRect);
    vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockReturnValue(2500);
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(window.innerHeight);
    vi.spyOn(document.documentElement, 'scrollTop', 'get').mockReturnValue(500);
    fireEvent.scroll(document);
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(true);
  });

  it('restores the browser-only demos selected pool and requests', async () => {
    const state = seededDemoState();
    const actor = state.identities[0]!;
    const onboarding = onboarded({ accountId: actor.accountId });
    onboarding.review!.approvedPoolIds = state.pools.map((pool) => pool.poolId);
    onboarding.ledgerSteps = [
      onboarding.ledgerSteps[0]!,
      ...state.pools.map((pool) => ({
        ...onboarding.ledgerSteps[1]!,
        key: accessStep(pool.poolId),
      })),
    ];
    state.onboardings.push(onboarding);
    const backend = createFixtureBackend({ state, latencyMs: 0 });
    const show = () => (
      <DemoRuntime backend={backend}>
        <App />
      </DemoRuntime>
    );
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, 'Trade');
    const selected = state.pools[1]!;
    await pick(user, 'Pool', selected.name);
    const requests = screen
      .getByRole('heading', { name: 'Your swap requests' })
      .closest('[data-slot="card"]')!.parentElement!;
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({
      top: 20,
      bottom: 200,
    } as DOMRect);
    fireEvent.scroll(screen.getByRole('main').parentElement!);
    first.unmount();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(show());
    await screen.findByLabelText('Pool');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(selected.name);
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
  });
});
