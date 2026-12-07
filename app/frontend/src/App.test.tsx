import {
  DexClientError,
  type DepositRequest,
  type DepositRequestPage,
  type DepositStatus,
  type Profile,
} from '@canton-dex/client';
import { createPartySetupWizard, createWalletConnection, WalletError } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { createPoolForTest } from './test/client';
import { clickButton, clientForTest, createOnboardingIn, createParty, signer } from './test/onboarding';
import {
  createCip103WalletForTest,
  createPartySetupWizardForTest,
  createSnapWalletForTest,
  createWalletConnectionForTest,
} from './test/wallets';

const approvedOnboarding = createOnboardingIn('AWAITING_PARTY');

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

function createSignedInState(subject: string): AuthState {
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
    loadAccessToken: vi.fn(() => Promise.resolve('access-token')),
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
const bitcoinPool = createPoolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const goldPool = createPoolForTest('gold-pool', 'deXAU');

function traderSetup() {
  const session = setup(createSignedInState('trader-subject'));
  session.client.loadProfile.mockResolvedValue(trader);
  session.client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
  session.client.pools.listPools.mockResolvedValue([bitcoinPool]);
  return session;
}

function operatorSetup() {
  const session = setup(createSignedInState('operator-subject'));
  session.client.loadProfile.mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  session.client.admin.listOnboardings.mockResolvedValue([]);
  return session;
}

function depositRequest(requestId: string, poolId = bitcoinPool.poolId): DepositRequest {
  return {
    requestId,
    poolId,
    traderAccountId: trader.accountId,
    status: 'unsigned',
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
  fireEvent.click(await screen.findByRole('link', { name: 'Pools' }));
  await clickButton('View pool dCBTC/cUSDC');
}

function createStatusReply(outcome: DepositStatus['outcome']) {
  return (requestId: string) => Promise.resolve({ requestId, outcome });
}

function depositSetup(walletKind: 'snap' | 'cip103' = 'snap') {
  const setup = traderSetup();
  const { client } = setup;
  const onboarding = createOnboardingIn('COMPLETED');
  const partyId = onboarding.verifiedPartyId ?? '';
  client.onboarding.loadOwnOnboarding.mockResolvedValue(onboarding);
  const wallet = createSnapWalletForTest();
  wallet.signDeposit.mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const connection = createWalletConnectionForTest();
  connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.5',
    expectedLpAmount: '3.25',
    minLpOut: '3.23375',
    minRatio: '399.99',
    maxRatio: '404.01',
    settlementDeadline: '2030-12-03T14:00:00Z',
  });
  // The UI forwards the preparation to its wallet adapter, which has its own command tests.
  vi.mocked(client.depositRequests.prepareDeposit, { partial: true }).mockImplementation((requestId, quote) =>
    Promise.resolve({ outcome: 'prepared', wallet: walletKind, requestId, quote }),
  );
  async function reviewDeposit() {
    setup.show();
    await openBitcoinPool();
    await reviewBitcoinAmounts();
  }
  return { ...setup, wallet, connection, partyId, reviewDeposit };
}

async function reviewBitcoinAmounts() {
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25' } });
  await screen.findByDisplayValue('100.5');
  await clickButton('Review deposit');
}

it('offers signup and retries failed sign-in without loading protected data', async () => {
  const { auth, client, show } = setup();
  auth.login.mockRejectedValueOnce(new Error('Identity provider unavailable'));
  const loadProfile = vi.spyOn(client, 'loadProfile');
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Create an account' }));
  expect(auth.register).toHaveBeenCalledOnce();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Identity provider unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(auth.login).toHaveBeenCalledTimes(2);
  expect(loadProfile).not.toHaveBeenCalled();
});

it('uses the backend operator role to open the review queue and can sign out', async () => {
  const { auth, client, show } = setup(createSignedInState('operator-subject'));
  vi.spyOn(client, 'loadProfile').mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue([]);
  const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding');
  show();
  await screen.findByRole('heading', { name: 'Onboarding requests' });
  expect(loadOwnOnboarding).not.toHaveBeenCalled();
  expect(client.depositRequests.list).not.toHaveBeenCalled();
  expect(screen.queryByRole('link', { name: 'Pools' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
});

it.each([
  ['unsigned', 'Unsigned'],
  ['pending', 'Unconfirmed'],
  ['confirmed', 'Funds locked'],
] as const)('shows %s as %s in the operator list and details after retry', async (status, label) => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.list.mockRejectedValueOnce(new Error('Requests unavailable')).mockResolvedValue({
    ...requestPage('deposit-a'),
    items: [{ ...depositRequest('deposit-a'), status }],
  });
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
  expect(table.getByRole('cell', { name: label })).toBeDefined();
  fireEvent.click(table.getByRole('button', { name: 'Details for request deposit-a' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Deposit request deposit-a' }));
  expect(dialog.getByText(label)).toBeDefined();
  expect(dialog.getByText('deposit-a')).toBeDefined();
  expect(dialog.getByText(trader.accountId)).toBeDefined();
  expect(dialog.getByText(bitcoinPool.poolId)).toBeDefined();
  fireEvent.click(dialog.getByRole('button', { name: /close/i }));
  expect(client.pools.listPools).not.toHaveBeenCalled();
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
  expect(list).toHaveBeenCalledOnce();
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
    expect(client.pools.listPools).not.toHaveBeenCalled();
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

  client.loadProfile.mockRejectedValueOnce(new Error('Profile unavailable'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Profile unavailable');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Deposit requests' });
});

it('waits for a successful account read before opening the trader application', async () => {
  const { client, show } = setup(createSignedInState('trader-subject'));
  vi.spyOn(client, 'loadProfile').mockRejectedValueOnce(new Error('API unavailable')).mockResolvedValue(trader);
  const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
  show();
  await screen.findByText('API unavailable');
  expect(loadOwnOnboarding).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Submit application' });
});

it('opens the new role on its initial screen when the account role changes', async () => {
  const { client, show } = setup(createSignedInState('same-subject'));
  client.loadProfile.mockResolvedValueOnce(trader).mockResolvedValue({ ...trader, role: 'OPERATOR' });
  client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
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
  client.pools.listPools.mockResolvedValue([bitcoinPool, { ...goldPool, hasPoolAccess: false }]);
  show();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Trader draft' },
  });
  fireEvent.click(screen.getByRole('link', { name: 'Pools' }));

  const bitcoinCard = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  const goldCard = within(screen.getByRole('group', { name: 'deXAU/cUSDC' }));
  expect(bitcoinCard.getByText('Access approved')).toBeDefined();
  expect(goldCard.getByText('Access required')).toBeDefined();
  expect(bitcoinCard.getByText('100000.1234567891 cUSDC per dCBTC')).toBeDefined();
  expect(goldCard.getByText('Spot price unavailable')).toBeDefined();

  fireEvent.click(bitcoinCard.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'Set your position', description: bitcoinPool.name })).toBe(
    document.activeElement,
  );
  expect(screen.getByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeDefined();
  const bitcoinDeposit = screen.getByRole('form', { name: 'Amounts' });
  const bitcoinAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' });
  const bitcoinQuoteAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', {
    name: 'Deposit cUSDC',
  });
  const bitcoinSubmit = within(bitcoinDeposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  fireEvent.change(bitcoinAmount, { target: { value: '25e-2' } });
  expect(bitcoinSubmit.disabled).toBe(true);
  expect(fireEvent.submit(bitcoinDeposit)).toBe(false);
  expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
  fireEvent.change(bitcoinQuoteAmount, { target: { value: '100.5' } });
  expect(bitcoinQuoteAmount.value).toBe('100.5');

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
  expect(within(goldDeposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' }).disabled).toBe(true);
  fireEvent.submit(goldDeposit);
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Legal name' })).value).toBe('Trader draft');
});

it('quotes the edited side and shows the exact amounts and limits before preparing a deposit', async () => {
  const { client, reviewDeposit, wallet } = depositSetup();
  await reviewDeposit();
  await screen.findByRole('heading', { name: 'Review deposit' });
  expect(screen.getByText('0.25 dCBTC')).toBeDefined();
  expect(screen.getByText('100.5 cUSDC')).toBeDefined();
  expect(screen.getByText('3.25 LP')).toBeDefined();
  expect(screen.getByText('3.23375 LP')).toBeDefined();
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();

  await clickButton('Edit amounts');
  await screen.findByDisplayValue('100.5');
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25 ' } });
  await screen.findByDisplayValue('100.5');
  client.depositRequests.quoteDeposit.mockRejectedValue(new Error('Quote unavailable'));
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '120' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Maximum slippage (bps)' }), { target: { value: '100' } });
  await screen.findByText('Quote unavailable');
  expect(client.depositRequests.quoteDeposit.mock.lastCall?.[0]).toEqual({
    poolId: bitcoinPool.poolId,
    side: 'quote',
    amount: '120',
    slippageBps: 100,
  });
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' }).value).toBe('');
  expect(wallet.signDeposit).not.toHaveBeenCalled();
});

it('asks the linked CIP-0103 wallet to submit before confirming the deposit with the backend', async () => {
  const { client, reviewDeposit, connection, partyId } = depositSetup('cip103');
  const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
  const approve = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103Deposit')
    .mockResolvedValue(undefined);
  connection.setSnapshot({ snapSession: null, cip103Wallet });
  client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Deposit request submitted. Funds are locked for settlement.');
  const requestId = client.depositRequests.prepareDeposit.mock.calls[0]?.[0];
  expect(cip103Wallet.reserve).toHaveBeenCalledBefore(client.depositRequests.prepareDeposit);
  expect(approve).toHaveBeenCalledOnce();
  expect(approve.mock.lastCall?.[3]).toBe(partyId);
  expect(client.depositRequests.reconcileDeposit).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(client.depositRequests.submitDeposit).not.toHaveBeenCalled();
});

it('uses a new request ID when another trader submits the same deposit after a lost response', async () => {
  const { client, reviewDeposit, emit, wallet } = depositSetup();
  const secondTrader = { ...trader, accountId: 'account-b', displayName: 'Trader B' };
  const submit = client.depositRequests.submitDeposit
    .mockRejectedValueOnce(new Error('Response lost'))
    .mockImplementation(createStatusReply('confirmed'));
  const reconcile = client.depositRequests.reconcileDeposit
    .mockImplementationOnce(createStatusReply('pending'))
    .mockImplementationOnce(createStatusReply('confirmed'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Response lost');

  client.loadProfile.mockResolvedValue(secondTrader);
  act(() => {
    emit(createSignedInState('subject-b'));
  });
  await screen.findByText(secondTrader.displayName);
  await clickButton('View pool dCBTC/cUSDC');
  await reviewBitcoinAmounts();
  await clickButton('Sign deposit request');
  await screen.findByText('Request reference');
  const [first, second] = submit.mock.calls;
  expect(second?.[0]).not.toBe(first?.[0]);
  expect(first?.[1]).toEqual({ signature: 'signed' });

  client.loadProfile.mockResolvedValue(trader);
  act(() => {
    emit(createSignedInState('trader-subject'));
  });
  await openBitcoinPool();
  await clickButton('Check status');
  await screen.findByText('Deposit request submitted. Funds are locked for settlement.');
  expect(reconcile.mock.calls).toEqual([[first?.[0]], [first?.[0]]]);
  expect(wallet.signDeposit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledTimes(2);
});

it('preserves the deposit confirmation when the tab returns and the account refresh fails', async () => {
  const { client, reviewDeposit } = depositSetup();
  client.loadProfile.mockResolvedValueOnce(trader).mockRejectedValueOnce(new Error('Account unavailable'));
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  const pending = Promise.withResolvers<undefined>();
  const submit = client.depositRequests.submitDeposit.mockImplementationOnce(async (requestId) => {
    await pending.promise;
    return { requestId, outcome: 'confirmed' };
  });
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByRole('button', { name: 'Check status' });

  visibility.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await resolveInAct(pending, undefined);

  visibility.mockReturnValue('visible');
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Account unavailable');
  expect(screen.queryByRole('form', { name: 'Amounts' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(within(await screen.findByRole('status')).getByText('Request reference')).toBeDefined();
  expect(submit).toHaveBeenCalledOnce();
});

it('reuses the Snap preparation after a declined signature and requires a new quote when it expires', async () => {
  const { client, reviewDeposit, wallet } = depositSetup();
  client.depositRequests.submitDeposit.mockImplementation(createStatusReply('pending'));
  client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('expired'));
  wallet.signDeposit.mockRejectedValueOnce(new WalletError('rejected', 'Signature declined'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Signature declined');
  expect(client.depositRequests.submitDeposit).not.toHaveBeenCalled();
  expect(client.depositRequests.reconcileDeposit).not.toHaveBeenCalled();
  await clickButton('Sign deposit request');
  await clickButton('Check status');
  await screen.findByText('The deposit preparation expired. Review a new quote.');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign deposit request' }).disabled).toBe(true);
  await clickButton('Edit amounts');
  await screen.findByRole('heading', { name: 'Amounts' });
  const requestId = client.depositRequests.prepareDeposit.mock.calls[0]?.[0];
  expect(wallet.signDeposit.mock.calls.map(([preparation]) => preparation.requestId)).toEqual([requestId, requestId]);
});

it.each(['initial load', 'refresh'])(
  'shows the empty catalogue only after a successful read when the %s fails',
  async (read) => {
    const { client, show } = setup(createSignedInState('trader-subject'));
    client.loadProfile.mockResolvedValue(trader);
    client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
    if (read === 'refresh') client.pools.listPools.mockResolvedValueOnce([]);
    client.pools.listPools.mockRejectedValueOnce(new Error('Catalogue unavailable')).mockResolvedValue([]);
    show();
    fireEvent.click(await screen.findByRole('link', { name: 'Pools' }));
    if (read === 'refresh') {
      await screen.findByText('No pools available.');
      fireEvent(document, new Event('visibilitychange'));
    }
    await screen.findByText('Catalogue unavailable');
    expect(screen.queryByText('No pools available.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No pools available.');
    expect(screen.queryByText('Catalogue unavailable')).toBeNull();
  },
);

it('reports a failed refresh on the open pool and replaces stale access on retry', async () => {
  const { client, show } = traderSetup();
  client.pools.listPools
    .mockResolvedValueOnce([bitcoinPool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...bitcoinPool, spotPrice: '200000.25', hasPoolAccess: false }]);
  show();
  fireEvent.click(await screen.findByRole('link', { name: 'Pools' }));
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
  const { client, show, emit } = setup(createSignedInState('subject-a'));
  let resolveNext!: (profile: Profile) => void;
  vi.spyOn(client, 'loadProfile')
    .mockResolvedValueOnce(trader)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNext = resolve;
        }),
    );
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
  show();
  await screen.findByRole('button', { name: 'Submit application' });
  fireEvent.change(screen.getByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Private application draft' },
  });

  act(() => {
    emit(createSignedInState('subject-b'));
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
  const loadProfile = vi.spyOn(client, 'loadProfile');
  show();
  expect(screen.getByRole('status').textContent).toBe('Starting…');
  expect(screen.queryByRole('button')).toBeNull();
  expect(loadProfile).not.toHaveBeenCalled();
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
  vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
  show();
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.getByRole('heading', { name: 'Sign in to Canton DEX' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  act(() => {
    emit(createSignedInState('trader-subject'));
  });
  await screen.findByText('Trader A');
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Sign in to Canton DEX' })).toBeNull();
});

it('returns to the sign-in panel and drops the account screen on sign-out', async () => {
  const { client, show, emit } = setup(createSignedInState('trader-subject'));
  vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
  show();
  await screen.findByText('Trader A');
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.queryByText('Trader A')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeDefined();
});

it('shows a failed sign-out and lets the trader try again', async () => {
  const { auth, client, show } = setup(createSignedInState('trader-subject'));
  vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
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
  const { auth, client, show } = setup(createSignedInState('trader-subject'));
  const order: string[] = [];
  auth.logout.mockImplementation(() => {
    order.push('logout');
    return Promise.resolve();
  });
  vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue({ ...approvedOnboarding });
  const connection = createWalletConnectionForTest();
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

it.each(['Pools', 'Account'])('discards a party signature that arrives on %s after leaving Account', async (page) => {
  const { client, show } = setup(createSignedInState('trader-subject'));
  client.loadProfile.mockResolvedValue(trader);
  client.onboarding.loadOwnOnboarding.mockResolvedValue({ ...approvedOnboarding, party: createParty('PREPARED') });
  client.pools.listPools.mockResolvedValue([]);
  const wallet = createSnapWalletForTest();
  const prompt = Promise.withResolvers<{ signature: string; fingerprint: string }>();
  wallet.loadPublicKey.mockResolvedValue(signer);
  wallet.signTopology.mockReturnValue(prompt.promise);
  const snapSession = { wallet, isCurrent: () => true };
  const connection = createWalletConnectionForTest();
  connection.setSnapshot({ snapSession });
  vi.mocked(createWalletConnection).mockReturnValueOnce(connection);
  vi.mocked(createPartySetupWizard).mockImplementation(() =>
    createPartySetupWizardForTest({ phase: 'snap', snapSession }),
  );
  show();

  await clickButton('Verify wallet key');
  await clickButton('Sign and register with MetaMask');
  expect(wallet.signTopology).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('link', { name: 'Pools' }));
  await screen.findByRole('heading', { name: 'Pools' });
  if (page === 'Account') {
    fireEvent.click(screen.getByRole('link', { name: 'Account' }));
    await screen.findByRole('heading', { name: 'Register your party' });
  }
  await act(async () => {
    prompt.resolve({ signature: 'signature', fingerprint: signer.fingerprint });
    await prompt.promise;
  });
  expect(client.onboarding.submitParty).not.toHaveBeenCalled();
});

it.each(['Faucet', 'Account', 'Pools'])(
  'keeps the connected trader wallet in the navbar on the %s screen',
  async (page) => {
    const { client, show } = setup(createSignedInState('navbar-trader'));
    vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
    vi.spyOn(client.faucet, 'listInstruments').mockResolvedValue([]);
    client.pools.listPools.mockResolvedValue([]);
    const wallet = createSnapWalletForTest();
    const connection = createWalletConnectionForTest();
    connection.connectSnap.mockImplementation(() => {
      connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
      return Promise.resolve();
    });
    connection.disconnect.mockImplementation(() => {
      connection.setSnapshot({ snapSession: null });
    });
    vi.mocked(createWalletConnection).mockReturnValueOnce(connection);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'MetaMask + Canton Snap' }));
    expect(connection.connectSnap).toHaveBeenCalledOnce();
    const link = within(screen.getByRole('navigation', { name: 'Trader navigation' })).getByRole('link', {
      name: page,
    });
    fireEvent.click(link);
    await waitFor(() => {
      expect(link.getAttribute('aria-current')).toBe('page');
    });
    expect(
      screen
        .getByRole('navigation', { name: 'Trader navigation' })
        .contains(screen.getByRole('button', { name: 'Disconnect wallet' })),
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect wallet' }));
    expect(connection.disconnect).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeDefined();
  },
);
