import { DexClientError, type DepositRequest, type DepositRequestPage, type Profile } from '@canton-dex/client';
import { createWalletConnection } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { clientForTest, poolForTest } from './test/client';
import { clickButton, onboardingIn } from './test/onboarding';
import { walletConnectionForTest } from './test/wallets';

const approvedOnboarding = onboardingIn('AWAITING_PARTY');

function signedIn(subject: string): AuthState {
  return { status: 'authenticated', issuer: 'https://login.example/realms/Dex', subject };
}

function setup(initial: AuthState = { status: 'anonymous' }) {
  let state = initial;
  let notify = () => {};
  const auth = {
    start: vi.fn(),
    subscribe: (onChange: () => void) => {
      notify = onChange;
      return () => {
        notify = () => {};
      };
    },
    getSnapshot: () => state,
    login: vi.fn(async () => {}),
    register: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    accessToken: vi.fn(() => Promise.resolve('access-token')),
  } satisfies AuthAdapter;
  const client = clientForTest();
  const show = () => render(<App auth={auth} client={client} />);
  return {
    auth,
    client,
    show,
    emit: (next: AuthState) => {
      state = next;
      notify();
    },
  };
}

const trader: Profile = { accountId: 'account-a', displayName: 'Trader A', role: 'TRADER', partyId: null };
const bitcoinPool = poolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const goldPool = poolForTest('gold-pool', 'deXAU');

function traderSetup() {
  const session = setup(signedIn('trader-subject'));
  session.client.me.mockResolvedValue(trader);
  session.client.onboarding.mine.mockResolvedValue(null);
  session.client.pools.list.mockResolvedValue([bitcoinPool]);
  return session;
}

function operatorSetup() {
  const session = setup(signedIn('operator-subject'));
  session.client.me.mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  session.client.admin.listOnboardings.mockResolvedValue([]);
  return session;
}

function depositRequest(requestId: string, poolId = bitcoinPool.poolId): DepositRequest {
  return {
    requestId,
    poolId,
    traderAccountId: trader.accountId,
    baseAmount: '0.25',
    quoteAmount: '100.5',
    createdAt: '2026-12-03T14:00:00.000Z',
  };
}

function requestPage(id: string, nextCursor: string | null = null): DepositRequestPage {
  return { items: [depositRequest(id)], nextCursor, pools: [bitcoinPool] };
}

function resolveInAct<T>(pending: PromiseWithResolvers<T>, value: T) {
  return act(async () => {
    pending.resolve(value);
    await pending.promise;
  });
}

async function openBitcoinPool() {
  await clickButton('Pools');
  await clickButton('View pool dCBTC/cUSDC');
}

function depositBitcoin(baseAmount: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: baseAmount } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '100.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Request deposit' }));
}

it('offers signup and retries failed sign-in without loading protected data', async () => {
  const { auth, client, show } = setup();
  auth.login.mockRejectedValueOnce(new Error('Identity provider unavailable'));
  const me = vi.spyOn(client, 'me');
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Create an account' }));
  expect(auth.register).toHaveBeenCalledOnce();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Identity provider unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(auth.login).toHaveBeenCalledTimes(2);
  expect(me).not.toHaveBeenCalled();
});

it('uses the backend operator role to open the review queue and can sign out', async () => {
  const { auth, client, show } = setup(signedIn('operator-subject'));
  vi.spyOn(client, 'me').mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue([]);
  const mine = vi.spyOn(client.onboarding, 'mine');
  show();
  await screen.findByRole('heading', { name: 'Onboarding requests' });
  expect(mine).not.toHaveBeenCalled();
  expect(client.depositRequests.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Pools' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
});

it('lets the operator inspect unsigned deposit requests after retrying the initial read', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.list
    .mockRejectedValueOnce(new Error('Requests unavailable'))
    .mockResolvedValue(requestPage('deposit-a'));
  show();
  await clickButton('Deposit requests');
  await screen.findByText('Requests unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  const table = within(await screen.findByRole('table', { name: 'Deposit requests' }));
  expect(list).toHaveBeenCalledTimes(2);
  expect(list.mock.calls[1]?.[0]?.cursor).toBeUndefined();
  await table.findByRole('cell', { name: bitcoinPool.name });
  expect(table.getByText(trader.accountId)).toBeDefined();
  expect(table.getByRole('cell', { name: '0.25 dCBTC + 100.5 cUSDC' })).toBeDefined();
  expect(table.getByRole('cell', { name: 'Unsigned' })).toBeDefined();
  fireEvent.click(table.getByRole('button', { name: 'Details for request deposit-a' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Deposit request deposit-a' }));
  expect(dialog.getByText('deposit-a')).toBeDefined();
  expect(dialog.getByText(trader.accountId)).toBeDefined();
  expect(dialog.getByText(bitcoinPool.poolId)).toBeDefined();
  fireEvent.click(dialog.getByRole('button', { name: /close/i }));
  expect(client.pools.list).not.toHaveBeenCalled();
});

it('sends explicit searches, appends a page, and refreshes the first page of the active search', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.list
    .mockResolvedValueOnce(requestPage('initial', 'initial-cursor'))
    .mockResolvedValueOnce(requestPage('search-first', 'search-cursor'))
    .mockResolvedValueOnce(requestPage('search-next'))
    .mockResolvedValueOnce(requestPage('refreshed'))
    .mockResolvedValueOnce(requestPage('all-requests'));
  show();
  await clickButton('Deposit requests');
  await screen.findByRole('button', { name: 'Details for request initial' });
  const search = () => screen.getByRole('searchbox', { name: 'Search requests' });
  fireEvent.change(search(), { target: { value: 'cbtc' } });
  expect(list).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByRole('button', { name: 'Details for request search-first' });
  expect(list.mock.calls[1]?.[0]).toMatchObject({ search: 'cbtc' });
  expect(list.mock.calls[1]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Details for request initial' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', { name: 'Details for request search-next' });
  expect(list.mock.calls[2]?.[0]).toMatchObject({ search: 'cbtc', cursor: 'search-cursor' });
  expect(
    screen.getAllByRole('button', { name: /Details for request search-/ }).map((button) => button.ariaLabel),
  ).toEqual(['Details for request search-first', 'Details for request search-next']);
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  fireEvent.change(search(), { target: { value: 'unsubmitted edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('button', { name: 'Details for request refreshed' });
  expect(list.mock.calls[3]?.[0]).toMatchObject({ search: 'cbtc' });
  expect(list.mock.calls[3]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Details for request search-first' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Details for request search-next' })).toBeNull();

  fireEvent.change(search(), { target: { value: '' } });
  expect(list).toHaveBeenCalledTimes(4);
  fireEvent.submit(screen.getByRole('search', { name: 'Deposit requests' }));
  await screen.findByRole('button', { name: 'Details for request all-requests' });
  expect(list).toHaveBeenCalledTimes(5);
  expect(list.mock.calls[4]?.[0]?.search).toBeUndefined();
  expect(list.mock.calls[4]?.[0]?.cursor).toBeUndefined();
});

it('retries a transient page failure with the same cursor and restarts after the cursor expires', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.list
    .mockResolvedValueOnce(requestPage('previous', 'page-cursor'))
    .mockRejectedValueOnce(new Error('Next page unavailable'))
    .mockRejectedValueOnce(new DexClientError('http', 'Cursor expired', { status: 400 }))
    .mockResolvedValueOnce(requestPage('restarted'));
  show();
  await clickButton('Deposit requests');
  await screen.findByRole('button', { name: 'Details for request previous' });
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByText('Next page unavailable');
  expect(list.mock.calls[1]?.[0]?.cursor).toBe('page-cursor');
  expect(screen.getByRole('button', { name: 'Details for request previous' })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Cursor expired');
  expect(list.mock.calls[2]?.[0]?.cursor).toBe('page-cursor');
  expect(screen.queryByRole('button', { name: 'Details for request previous' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Details for request restarted' });
  expect(list.mock.calls[3]?.[0]?.cursor).toBeUndefined();
});

it('drops requests for newly out-of-scope pools when appending and clears the list on access denial', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.list
    .mockResolvedValueOnce({
      items: [depositRequest('gold-revoked', goldPool.poolId), depositRequest('btc-retained')],
      nextCursor: 'page-cursor',
      pools: [bitcoinPool, goldPool],
    })
    .mockResolvedValueOnce(requestPage('btc-appended'))
    .mockRejectedValueOnce(new DexClientError('http', 'Access denied', { status: 403 }))
    .mockRejectedValueOnce(new Error('Service unavailable'));
  show();
  await clickButton('Deposit requests');
  await screen.findByRole('button', { name: 'Details for request gold-revoked' });
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', { name: 'Details for request btc-appended' });
  expect(screen.getByRole('button', { name: 'Details for request btc-retained' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Details for request gold-revoked' })).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('Access denied');
  expect(screen.queryByRole('button', { name: 'Details for request btc-retained' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Details for request btc-appended' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Service unavailable');
  expect(list.mock.calls[3]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Details for request btc-appended' })).toBeNull();
});

it('keeps the operator list idle on focus, tab visibility changes, and elapsed time', async () => {
  vi.useFakeTimers();
  const { client, show } = operatorSetup();
  client.depositRequests.list.mockResolvedValue(requestPage('deposit-a'));
  const { unmount } = show();
  try {
    await act(async () => {});
    expect(client.depositRequests.list).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Deposit requests' }));
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Details for request deposit-a' })).toBeDefined();
    expect(client.depositRequests.list).toHaveBeenCalledOnce();

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    await act(async () => {
      visibility.mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      visibility.mockReturnValue('visible');
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('focus'));
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(client.depositRequests.list).toHaveBeenCalledOnce();
    expect(client.pools.list).not.toHaveBeenCalled();
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

it('aborts a request list read when the operator leaves the section', async () => {
  const { client, show } = operatorSetup();
  const pending = Promise.withResolvers<DepositRequestPage>();
  const list = client.depositRequests.list
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(requestPage('new-section'));
  show();
  await clickButton('Deposit requests');
  await waitFor(() => {
    expect(list).toHaveBeenCalledOnce();
  });
  fireEvent.submit(screen.getByRole('search', { name: 'Deposit requests' }));
  expect(list).toHaveBeenCalledOnce();
  const signal = list.mock.calls[0]?.[0]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Onboarding' }));
  expect(signal?.aborted).toBe(true);

  await clickButton('Deposit requests');
  await screen.findByRole('button', { name: 'Details for request new-section' });
  await resolveInAct(pending, requestPage('old-section'));
  expect(screen.queryByRole('button', { name: 'Details for request old-section' })).toBeNull();
});

it('closes open request details when it can no longer verify the operator profile', async () => {
  const { client, show } = operatorSetup();
  client.depositRequests.list.mockResolvedValue(requestPage('deposit-b'));
  show();
  await clickButton('Deposit requests');
  fireEvent.click(await screen.findByRole('button', { name: 'Details for request deposit-b' }));
  expect(screen.getByRole('dialog')).toBeDefined();

  client.me.mockRejectedValueOnce(new Error('Profile unavailable'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Profile unavailable');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Deposit requests' });
});

it('waits for a successful account read before opening the trader application', async () => {
  const { client, show } = setup(signedIn('trader-subject'));
  vi.spyOn(client, 'me').mockRejectedValueOnce(new Error('API unavailable')).mockResolvedValue(trader);
  const mine = vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  await screen.findByText('API unavailable');
  expect(mine).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Submit application' });
});

it('opens the new role on its initial screen when the account role changes', async () => {
  const { client, show } = setup(signedIn('same-subject'));
  client.me.mockResolvedValueOnce(trader).mockResolvedValue({ ...trader, role: 'OPERATOR' });
  client.onboarding.mine.mockResolvedValue(null);
  client.pools.list.mockResolvedValue([bitcoinPool]);
  client.admin.listOnboardings.mockResolvedValue([]);
  show();
  await openBitcoinPool();
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByRole('heading', { name: 'Onboarding requests' });
  expect(screen.queryByRole('form', { name: 'Amounts' })).toBeNull();
  expect(client.depositRequests.list).not.toHaveBeenCalled();
});

it('opens an editable deposit form for each pool, including pools without a grant', async () => {
  const { client, show } = traderSetup();
  client.pools.list.mockResolvedValue([bitcoinPool, { ...goldPool, hasPoolAccess: false }]);
  show();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Trader draft' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Pools' }));

  await screen.findByRole('heading', { name: 'dCBTC/cUSDC' });
  expect(screen.getByRole('heading', { name: 'deXAU/cUSDC' })).toBeDefined();
  expect(screen.getByText('Access approved')).toBeDefined();
  expect(screen.getByText('Access required')).toBeDefined();
  expect(screen.getByText('100000.1234567891 cUSDC per dCBTC')).toBeDefined();
  expect(screen.getByText('Spot price unavailable')).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'Set your position', description: bitcoinPool.name })).toBe(
    document.activeElement,
  );
  expect(screen.getByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeDefined();
  const bitcoinDeposit = screen.getByRole('form', { name: 'Amounts' });
  const bitcoinAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' });
  const bitcoinQuoteAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', {
    name: 'Deposit cUSDC',
  });
  fireEvent.change(bitcoinAmount, { target: { value: '25e-2' } });
  fireEvent.change(bitcoinQuoteAmount, { target: { value: '100.5' } });
  expect(bitcoinQuoteAmount.value).toBe('100.5');
  const bitcoinSubmit = within(bitcoinDeposit).getByRole<HTMLButtonElement>('button', { name: 'Request deposit' });
  expect(bitcoinSubmit.disabled).toBe(true);
  expect(fireEvent.submit(bitcoinDeposit)).toBe(false);
  fireEvent.change(bitcoinAmount, { target: { value: '0.25' } });
  expect(bitcoinSubmit.disabled).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Change pool' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'Set your position' })).toBe(document.activeElement);
  const goldDeposit = screen.getByRole('form', { name: 'Amounts' });
  const goldAmount = within(goldDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit deXAU' });
  const goldQuoteAmount = within(goldDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit cUSDC' });
  fireEvent.change(goldAmount, { target: { value: '1.5' } });
  expect(goldAmount.value).toBe('1.5');
  expect(goldQuoteAmount.value).toBe('');
  fireEvent.change(goldQuoteAmount, { target: { value: '100.5' } });
  expect(within(goldDeposit).getByRole<HTMLButtonElement>('button', { name: 'Request deposit' }).disabled).toBe(true);
  fireEvent.submit(goldDeposit);
  expect(client.depositRequests.record).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Onboarding' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Legal name' }).value).toBe('Trader draft');
});

it('reuses the request ID for the same decimal amounts after an uncertain submission', async () => {
  const { client, show } = traderSetup();
  client.me.mockResolvedValueOnce(trader).mockRejectedValueOnce(new Error('Account unavailable'));
  client.pools.list.mockResolvedValue([{ ...bitcoinPool, spotPrice: null }]);
  const record = client.depositRequests.record
    .mockRejectedValueOnce(new Error('Response lost'))
    .mockRejectedValueOnce(
      new DexClientError('http', 'HTTP 409: This deposit request ID is already in use', { status: 409 }),
    )
    .mockImplementation((id, input) => Promise.resolve({ ...depositRequest(id), ...input }));
  show();

  await openBitcoinPool();
  depositBitcoin('0.25');
  await screen.findByText('Response lost');
  expect(record).toHaveBeenNthCalledWith(1, expect.any(String), {
    poolId: bitcoinPool.poolId,
    baseAmount: '0.25',
    quoteAmount: '100.5',
  });
  const requestId = record.mock.calls[0]?.[0];

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Account unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('heading', { name: 'dCBTC/cUSDC' });
  depositBitcoin('0.250');
  await screen.findByText('HTTP 409: This deposit request ID is already in use');
  expect(record).toHaveBeenNthCalledWith(2, requestId, {
    poolId: bitcoinPool.poolId,
    baseAmount: '0.250',
    quoteAmount: '100.5',
  });

  fireEvent.click(screen.getByRole('button', { name: 'Request deposit' }));
  const status = within(screen.getByRole('status'));
  fireEvent.click(await status.findByText('Request reference'));
  expect(status.getByRole('code').textContent).toBe(record.mock.calls[2]?.[0]);
  expect(record).toHaveBeenCalledTimes(3);
  expect(record.mock.calls[2]?.[0]).not.toBe(requestId);
});

it('shows a recorded request when the trader retries after navigating away during submission', async () => {
  const { client, show } = traderSetup();
  const pending = Promise.withResolvers<undefined>();
  const record = client.depositRequests.record.mockImplementationOnce(async (id, input) => {
    await pending.promise;
    return { ...depositRequest(id), ...input };
  });
  show();
  await openBitcoinPool();
  depositBitcoin('0.25');
  fireEvent.click(screen.getByRole('button', { name: 'Onboarding' }));
  await resolveInAct(pending, undefined);

  await openBitcoinPool();
  depositBitcoin('0.25');
  await screen.findByText('Request reference');
  expect(record).toHaveBeenCalledOnce();
});

it('preserves the deposit confirmation when the tab returns and the account refresh fails', async () => {
  const { client, show } = traderSetup();
  client.me.mockResolvedValueOnce(trader).mockRejectedValueOnce(new Error('Account unavailable'));
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  const pending = Promise.withResolvers<undefined>();
  const record = client.depositRequests.record.mockImplementationOnce(async (id, input) => {
    await pending.promise;
    return { ...depositRequest(id), ...input };
  });
  show();
  await openBitcoinPool();
  depositBitcoin('0.25');

  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await resolveInAct(pending, undefined);

  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Account unavailable');
  expect(screen.queryByRole('form', { name: 'Amounts' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(within(await screen.findByRole('status')).getByText('Request reference')).toBeDefined();
  expect(record).toHaveBeenCalledOnce();
});

it('offers a retry when the pool catalogue is unavailable', async () => {
  const { client, show } = setup(signedIn('trader-subject'));
  client.me.mockResolvedValue(trader);
  client.onboarding.mine.mockResolvedValue(null);
  client.pools.list.mockRejectedValueOnce(new Error('Catalogue unavailable')).mockResolvedValue([]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Pools' }));
  await screen.findByText('Catalogue unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('No pools available.');
});

it('reports a failed refresh on the open pool and replaces stale access on retry', async () => {
  const { client, show } = traderSetup();
  client.pools.list
    .mockResolvedValueOnce([bitcoinPool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...bitcoinPool, spotPrice: '200000.25', hasPoolAccess: false }]);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Pools' }));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const baseAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' });
  fireEvent.change(baseAmount, { target: { value: '1.25' } });
  expect(screen.getByText('Access approved')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(screen.queryByText('Access approved')).toBeNull();
  expect(screen.getByText('Access unavailable')).toBeDefined();
  expect(screen.queryByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Access required');
  expect(screen.getByText('1 dCBTC = 200000.25 cUSDC')).toBeDefined();
  expect(baseAmount.value).toBe('1.25');
});

it('removes the previous account screen immediately when the login subject changes', async () => {
  const { client, show, emit } = setup(signedIn('subject-a'));
  let resolveNext!: (profile: Profile) => void;
  vi.spyOn(client, 'me')
    .mockResolvedValueOnce(trader)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNext = resolve;
        }),
    );
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  await screen.findByRole('button', { name: 'Submit application' });
  fireEvent.change(screen.getByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Private application draft' },
  });

  act(() => {
    emit(signedIn('subject-b'));
  });
  expect(screen.queryByText('Trader A')).toBeNull();
  expect(screen.queryByDisplayValue('Private application draft')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  act(() => {
    resolveNext({ ...trader, accountId: 'account-b', displayName: 'Trader B' });
  });
  await screen.findByText('Trader B');
  const legalName = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Legal name' });
  expect(legalName.value).toBe('');
});

it('shows a starting line and no sign-in controls until the session check finishes', () => {
  const { client, show } = setup({ status: 'starting' });
  const me = vi.spyOn(client, 'me');
  show();
  expect(screen.getByRole('status').textContent).toBe('Starting…');
  expect(screen.queryByRole('button')).toBeNull();
  expect(me).not.toHaveBeenCalled();
});

it('explains a failed session check and reloads the page on retry', () => {
  const reload = vi.fn();
  const location = window.location;
  vi.stubGlobal('location', { href: location.href, origin: location.origin, pathname: location.pathname, reload });
  const { show } = setup({ status: 'failed', error: new Error('Could not connect to the sign-in service.') });
  show();
  expect(screen.getByText('Could not sign in')).toBeDefined();
  expect(screen.getByText(/Could not connect to the sign-in service\./)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(reload).toHaveBeenCalledOnce();
  vi.stubGlobal('location', location);
});

it('moves from starting to the sign-in panel and then to the account when the provider reports them', async () => {
  const { client, show, emit } = setup({ status: 'starting' });
  vi.spyOn(client, 'me').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.getByRole('heading', { name: 'Sign in to Canton DEX' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  act(() => {
    emit(signedIn('trader-subject'));
  });
  await screen.findByText('Trader A');
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Sign in to Canton DEX' })).toBeNull();
});

it('returns to the sign-in panel and drops the account screen on sign-out', async () => {
  const { client, show, emit } = setup(signedIn('trader-subject'));
  vi.spyOn(client, 'me').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  await screen.findByText('Trader A');
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.queryByText('Trader A')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeDefined();
});

it('shows a failed sign-out and lets the trader try again', async () => {
  const { auth, client, show } = setup(signedIn('trader-subject'));
  vi.spyOn(client, 'me').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  auth.logout.mockRejectedValueOnce(new Error('Sign-out service unavailable'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
  await screen.findByText(/Sign-out service unavailable/);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await waitFor(() => {
    expect(auth.logout).toHaveBeenCalledTimes(2);
  });
});

it('disables the sign-in controls while one of them is in progress', async () => {
  const { auth, show } = setup();
  let finish!: () => void;
  auth.login.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  show();
  const signIn = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' });
  fireEvent.click(signIn);
  fireEvent.click(signIn);
  await waitFor(() => {
    expect(signIn.disabled).toBe(true);
  });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create an account' }).disabled).toBe(true);
  await act(async () => {
    finish();
    await Promise.resolve();
  });
  expect(auth.login).toHaveBeenCalledOnce();
  expect(auth.register).not.toHaveBeenCalled();
});

it('disconnects the wallet before it signs the trader out', async () => {
  const { auth, client, show } = setup(signedIn('trader-subject'));
  const order: string[] = [];
  auth.logout.mockImplementation(() => {
    order.push('logout');
    return Promise.resolve();
  });
  vi.spyOn(client, 'me').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue({ ...approvedOnboarding });
  const connection = walletConnectionForTest();
  connection.disconnect.mockImplementation(() => {
    order.push('wallet');
  });
  vi.mocked(createWalletConnection).mockReturnValueOnce(connection);
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
  await waitFor(() => {
    expect(auth.logout).toHaveBeenCalledOnce();
  });
  expect(order).toEqual(['wallet', 'logout']);
});
