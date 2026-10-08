import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { useNotificationPublish, type NotificationDestination } from '../app/notifications';
import { DemoRuntime, DexProvider } from '../app/runtime';
import { SwapDesk } from '../features/swap/SwapDesk';
import { accessStep } from '../lib/api/ledger-steps';
import type { Profile } from '../lib/api/types';
import { createFixtureBackend } from '../mocks/client';
import { seededDemoState } from '../mocks/store';
import { keycloakSession, testClient } from './clients';
import { pick } from './listbox';
import { BALANCES, onboarded, POOL, POOL_ID, POOL_SUMMARY, TRADER } from './venue-fixtures';
import { goTo } from './flows';

const SECOND_POOL = { ...POOL, poolId: 'second-pool', name: 'Second pool' };
const storageKey = (profile: Profile) => `dex:workspace:keycloak:${profile.accountId}:${profile.role}`;

function venue(bothPools = true) {
  const onboarding = onboarded();
  if (bothPools) {
    onboarding.review!.approvedPoolIds.push(SECOND_POOL.poolId);
    onboarding.ledgerSteps.push({ ...onboarding.ledgerSteps[1]!, key: accessStep(SECOND_POOL.poolId) });
  }
  const get = vi.fn().mockImplementation((poolId: string) => Promise.resolve(poolId === POOL_ID ? POOL : SECOND_POOL));
  const client = testClient({
    onboarding: { mine: () => Promise.resolve(onboarding) },
    activity: () => Promise.resolve({ items: [], nextCursor: null }),
    pools: { access: () => Promise.resolve([POOL_ID, ...(bothPools ? [SECOND_POOL.poolId] : [])].map((poolId) => ({poolId, hasAccess:true, request:null}))), list: () => Promise.resolve([POOL_SUMMARY, { ...POOL_SUMMARY, ...SECOND_POOL }]), get },
    tokens: {
      balances: () => Promise.resolve(BALANCES),
      faucetStatus: () => Promise.resolve({ status: 'COMPLETED', updateId: null, error: null, errorCode: null }),
    },
    swaps: { activity: () => Promise.resolve({ items: [], nextCursor: null }) },
    lp: {
      positions: () => Promise.resolve({ items: [], asOfOffset: 1 }),
      deposits: () => Promise.resolve({ items: [], nextCursor: null }),
      withdrawals: () => Promise.resolve({ items: [], nextCursor: null }),
    },
  });
  const show = (profile = TRADER) => <DexProvider client={client} session={keycloakSession(profile)}><App /></DexProvider>;
  return { show, get, client };
}

async function navigate(user: ReturnType<typeof userEvent.setup>, name: string) {
  await goTo(user, name);
}

async function amountForm(user: ReturnType<typeof userEvent.setup>, amount: string) {
  if (amount === 'Maximum BTC' && !screen.queryByLabelText(amount)) {
    await user.click(await screen.findByRole('button', { name: 'Add liquidity' }));
  }
  return screen.findByLabelText(amount);
}

async function depositActivity(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Escape}');
  await user.click(screen.getByRole('tab', { name: 'Activity' }));
  await user.click(screen.getByRole('tab', { name: 'Deposits' }));
}

function requestsSection(title: string) {
  return title === 'Your deposits'
    ? screen.getByRole('region', { name: 'Request history' })
    : screen.getByRole('heading', { name: title }).closest('[data-slot="card"]')!.parentElement!;
}

function RequestNotice({ destination }: { destination: NotificationDestination }) {
  const publish = useNotificationPublish();
  return <button onClick={() => publish([{ id: 'request-update', title: 'Request updated', destination }])}>
    Publish request update
  </button>;
}

afterEach(() => vi.restoreAllMocks());

describe('workspace location after a reload', () => {
  it.each([
    { section: 'Swap', history: 'Your swaps', amount: 'Amount in (BTC)' },
    { section: 'Portfolio', history: 'Your deposits', amount: 'Maximum BTC' },
  ])('restores $section context after selecting the active navigation entry again, without restoring its draft', async ({ section, history, amount }) => {
    const { show } = venue();
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, section);
    await amountForm(user, amount);
    await pick(user, 'Pool', SECOND_POOL.name);
    await user.type(await screen.findByLabelText(amount), '0.05');
    if (section === 'Portfolio') await depositActivity(user);
    const requests = requestsSection(history);
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({ top: 20 } as DOMRect);
    fireEvent.scroll(screen.getByRole('main').parentElement!);
    await navigate(user, section);
    if (section === 'Portfolio') await amountForm(user, amount);
    expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
    expect(screen.getByLabelText(amount)).toHaveValue(section === 'Swap' ? '0.05' : '');
    if (section === 'Portfolio') await user.keyboard('{Escape}');

    const saved = JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!);
    expect(saved).toEqual({
      name: section === 'Swap' ? 'trader-swap' : 'trader-liquidity',
      poolId: SECOND_POOL.poolId,
      requests: true,
      ...(section === 'Portfolio' ? { activity: 'deposits' } : {}),
    });
    first.unmount();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(show());
    if (section === 'Portfolio') {
      await screen.findByRole('heading', { name: history });
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
    }
    await amountForm(user, amount);
    await waitFor(() => expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name));
    expect(screen.getByLabelText(amount)).toHaveValue('');
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
    if (section === 'Portfolio') await user.keyboard('{Escape}');
    const restored = scroll.mock.contexts.find((element: unknown) => element instanceof Element && element.contains(screen.getByRole('heading', { name: history })));
    expect(restored).toBeInstanceOf(HTMLElement);
    vi.spyOn(restored as HTMLElement, 'getBoundingClientRect').mockReturnValue({ top: 1000 } as DOMRect);
    fireEvent.scroll(screen.getByRole('main').parentElement!);
    if (section === 'Portfolio') {
      expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(true);
      await user.click(screen.getByRole('tab', { name: 'Positions' }));
    }
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(false);
    expect(scroll.mock.calls.filter(([options]) => typeof options === 'object' && options?.block === 'start')).toHaveLength(1);
  });

  it.each([
    { section: 'Swap', destination: 'trader-swap', amount: 'Amount in (BTC)' },
    { section: 'Portfolio', destination: 'trader-liquidity', amount: 'Maximum BTC' },
  ] as const)('keeps $section pool selection after opening a same-section notification and reloading', async ({ section, destination, amount }) => {
    const { client } = venue();
    const show = () => <DexProvider client={client} session={keycloakSession(TRADER)}>
      <App />
      <RequestNotice destination={destination} />
    </DexProvider>;
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, section);
    await amountForm(user, amount);
    await pick(user, 'Pool', SECOND_POOL.name);
    if (section === 'Portfolio') await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Publish request update' }));
    await user.click(screen.getByRole('button', { name: /^Notifications/ }));
    const panel = screen.getByRole('dialog', { name: 'Notifications' });
    await user.click(within(panel).getByRole('button', { name: 'View: Request updated' }));
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).not.toBeInTheDocument();
    if (section === 'Portfolio') await amountForm(user, amount);
    expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
    first.unmount();
    render(show());
    await amountForm(user, amount);
    expect(screen.getByLabelText('Pool')).toHaveTextContent(SECOND_POOL.name);
  });

  it('keeps two traders locations separate when they switch accounts', async () => {
    const { show } = venue();
    const other = { ...TRADER, accountId: 'other-trader', displayName: 'Other trader' };
    const user = userEvent.setup();
    const view = render(show());
    await navigate(user, 'Swap');
    await screen.findByLabelText('Amount in (BTC)');
    view.rerender(show(other));
    expect(await screen.findByRole('heading', { name: 'Account overview' })).toBeInTheDocument();
    await navigate(user, 'Portfolio');
    await amountForm(user, 'Maximum BTC');
    view.rerender(show());
    expect(await screen.findByLabelText('Amount in (BTC)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Maximum BTC')).not.toBeInTheDocument();
  });

  it('ignores a saved operator screen for a trader and a pool whose access was removed', async () => {
    const { show, get } = venue(false);
    window.sessionStorage.setItem(storageKey(TRADER), JSON.stringify({ name: 'operator-settlement' }));
    const first = render(show());
    expect(await screen.findByRole('heading', { name: 'Swap', level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Settlement' })).not.toBeInTheDocument();
    first.unmount();
    window.sessionStorage.setItem(storageKey(TRADER), JSON.stringify({ name: 'trader-swap', poolId: SECOND_POOL.poolId }));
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
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage denied'); });
    await navigate(userEvent.setup(), 'Swap');
    expect(await screen.findByLabelText('Amount in (BTC)')).toBeInTheDocument();
  });

  it('restores request history after a failed account read is retried', async () => {
    const { client } = venue();
    client.onboarding.mine = vi.fn().mockRejectedValueOnce(new Error('Account unavailable')).mockResolvedValue(onboarded());
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(<DexProvider client={client} session={keycloakSession(TRADER)}>
      <SwapDesk restoreRequests onGoToOnboarding={() => {}} />
    </DexProvider>);
    await screen.findByText('Account unavailable');
    expect(scroll).not.toHaveBeenCalledWith({ block: 'start' });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByLabelText('Amount in (BTC)');
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
  });

  it('remembers a short request history visible at the bottom of the desktop scroller', async () => {
    const { show } = venue();
    render(show());
    await navigate(userEvent.setup(), 'Swap');
    await screen.findByLabelText('Amount in (BTC)');
    const requests = screen.getByRole('heading', { name: 'Your swaps' }).closest('[data-slot="card"]')!.parentElement!;
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({ top: 400, bottom: 550 } as DOMRect);
    const scroller = screen.getByRole('main').parentElement!;
    Object.defineProperties(scroller, {
      clientHeight: { value: 600 }, scrollHeight: { value: 1000 }, scrollTop: { value: 400 },
    });
    fireEvent.scroll(scroller);
    expect(JSON.parse(window.sessionStorage.getItem(storageKey(TRADER))!).requests).toBe(true);
  });

  it('uses the viewport when the compact layout scrolls the document', async () => {
    const { show } = venue();
    render(show());
    await navigate(userEvent.setup(), 'Swap');
    await screen.findByLabelText('Amount in (BTC)');
    const requests = screen.getByRole('heading', { name: 'Your swaps' }).closest('[data-slot="card"]')!.parentElement!;
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500 } as DOMRect);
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
    onboarding.ledgerSteps = [onboarding.ledgerSteps[0]!, ...state.pools.map((pool) => ({
      ...onboarding.ledgerSteps[1]!, key: accessStep(pool.poolId),
    }))];
    state.onboardings.push(onboarding);
    const backend = createFixtureBackend({ state, latencyMs: 0 });
    const show = () => <DemoRuntime backend={backend}><App /></DemoRuntime>;
    const user = userEvent.setup();
    const first = render(show());
    await navigate(user, 'Swap');
    const selected = state.pools[1]!;
    await pick(user, 'Pool', selected.name);
    const requests = screen.getByRole('heading', { name: 'Your swap requests' }).closest('[data-slot="card"]')!.parentElement!;
    vi.spyOn(requests, 'getBoundingClientRect').mockReturnValue({ top: 20, bottom: 200 } as DOMRect);
    fireEvent.scroll(screen.getByRole('main').parentElement!);
    first.unmount();
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    render(show());
    await screen.findByLabelText('Pool');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(selected.name);
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: 'start' }));
  });
});
