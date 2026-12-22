import {
  DexClientError,
  type DepositRequest,
  type DepositRequestPage,
  type LiquidityRequestResult,
  type LiquidityRequestStatus,
  type Profile,
} from '@canton-dex/client';
import { createPartySetupWizard, createWalletConnection, WalletError } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import {
  formatRequestReference,
  poolPausedBadgeLabel,
  poolRunningLabel,
  poolStatusUnavailableLabel,
} from './features/pools/helpers';
import { RESULT_POLL_MS } from './features/pools/useLiquidityRequest';
import { createBalanceForTest, createPoolForTest, mockPoolBalances } from './test/client';
import {
  applied,
  clickButton,
  closeRequestDetails,
  clientForTest,
  createOnboardingIn,
  createParty,
  openRequestDetails,
  selectTab,
  signer,
} from './test/onboarding';
import { createSwapRecoveryForTest, createSwapRequestForTest } from './test/swaps';
import {
  createCip103WalletForTest,
  createPartySetupWizardForTest,
  createSnapWalletForTest,
  createUserRejection,
  createWalletConnectionForTest,
} from './test/wallets';

const approvedOnboarding = createOnboardingIn('AWAITING_PARTY');

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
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
  // The catalogue reads the positions for its cards.
  session.client.positions.listPositions.mockResolvedValue([]);
  return session;
}

function operatorSetup() {
  const session = setup(createSignedInState('operator-subject'));
  session.client.loadProfile.mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  session.client.admin.listOnboardings.mockResolvedValue([]);
  return session;
}

function createDepositRequest(requestId: string, poolId = bitcoinPool.poolId): DepositRequest {
  return {
    requestId,
    poolId,
    traderAccountId: trader.accountId,
    partyId: 'trader::party',
    status: 'pending',
    baseAmount: '0.25',
    quoteAmount: '100.5',
    createdAt: '2026-12-03T14:00:00.000Z',
  };
}

function createRequestPage(id: string, nextCursor: string | null = null): DepositRequestPage {
  return { items: [createDepositRequest(id)], nextCursor, pools: [bitcoinPool] };
}

/** Finds the button that opens a listed request's details, which shows the request ID shortened. */
const requestDetails = (requestId: string) => ({ name: `Details for request ${formatRequestReference(requestId)}` });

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

const settledResult = {
  outcome: 'settled',
  baseAmount: '0.25',
  quoteAmount: '100.5',
  lpAmount: '3.25',
  settledAt: '2030-12-03T13:00:00Z',
} as const;

const queuedDepositMessage = 'Deposit request submitted. Your funds are locked until the pool settles it.';
const deferredResult = {
  outcome: 'deferred',
  cause: 'BelowMinLpOut',
  deferrals: 1,
  retryAt: '2026-12-10T12:00:10Z',
} as const;

function createStatusReply(outcome: LiquidityRequestStatus['outcome'], result: LiquidityRequestResult = settledResult) {
  return (requestId: string): Promise<LiquidityRequestStatus> =>
    Promise.resolve(outcome === 'confirmed' ? { requestId, outcome, result } : { requestId, outcome });
}

function depositSetup(walletKind: 'snap' | 'cip103' = 'snap') {
  const setup = traderSetup();
  const { client } = setup;
  const onboarding = createOnboardingIn('COMPLETED');
  const partyId = onboarding.verifiedPartyId ?? '';
  client.onboarding.loadOwnOnboarding.mockResolvedValue(onboarding);
  mockPoolBalances(client, [
    createBalanceForTest('dCBTC', '0.25'),
    createBalanceForTest('cUSDC', '100.5'),
    createBalanceForTest(bitcoinPool.lpSymbol, '3'),
  ]);
  const wallet = createSnapWalletForTest();
  wallet.signDeposit.mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  const connection = createWalletConnectionForTest();
  connection.setSnapshot({ snapSession: { wallet, isCurrent: () => true } });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockImplementation((input) =>
    Promise.resolve({
      input,
      baseAmount: '0.25',
      quoteAmount: '100.5',
      expectedLpAmount: '3.25',
      baseDecimals: 6,
      quoteDecimals: 6,
      minLpOut: '3.23375',
      minRatio: '399.99',
      maxRatio: '404.01',
      settlementDeadline: '2030-12-03T14:00:00Z',
    }),
  );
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
  await selectTab('Deposit');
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
  await screen.findByRole('heading', { name: 'Onboardings' });
  expect(loadOwnOnboarding).not.toHaveBeenCalled();
  expect(client.depositRequests.listDepositRequests).not.toHaveBeenCalled();
  expect(screen.queryByRole('link', { name: 'Pools' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Connect wallet' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
});

const andesCapital = {
  ...applied,
  id: 'application-2',
  application: { ...applied.application, legalName: 'Andes Capital' },
};

it('counts on the Onboarding tab only the onboardings awaiting review that the operator did not open', async () => {
  const { client, show } = operatorSetup();
  const reviewed = {
    ...createOnboardingIn('AWAITING_PARTY'),
    id: 'application-3',
    application: { ...applied.application, legalName: 'Lago Markets' },
  };
  client.admin.listOnboardings.mockResolvedValue([applied, andesCapital, reviewed]);
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  show();
  const navigation = within(await within(screen.getByRole('banner')).findByRole('navigation', { name: 'Operator' }));
  await navigation.findByRole('button', { name: 'Onboarding (2)' });
  expect(navigation.getAllByRole('button').map((tab) => tab.textContent)).toEqual([
    'Onboarding (2)',
    'Pools',
    'Deposits',
    'Withdrawals',
    'Swaps',
  ]);
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Onboardings');
  expect(client.admin.listOnboardings).toHaveBeenCalledOnce();

  await clickButton(andesCapital.application.legalName);
  await navigation.findByRole('button', { name: 'Onboarding (1)' });
  await clickButton('All onboardings');
  await clickButton(applied.application.legalName);
  await navigation.findByRole('button', { name: 'Onboarding' });
  expect(navigation.queryByText(/\(\d+\)/)).toBeNull();
});

it('remembers the onboardings each operator opened after a reload', async () => {
  const { client, show, emit } = operatorSetup();
  client.admin.listOnboardings.mockResolvedValue([applied, andesCapital]);
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  const page = show();
  await clickButton(andesCapital.application.legalName);
  await screen.findByRole('button', { name: 'Onboarding (1)' });

  page.unmount();
  show();
  await screen.findByRole('button', { name: 'Onboarding (1)' });

  act(() => {
    emit(createSignedInState('another-operator'));
  });
  await screen.findByRole('button', { name: 'Onboarding (2)' });
});

it('hides refused onboardings from the list, the open application and the count until a read succeeds', async () => {
  const { client, show } = operatorSetup();
  client.admin.listOnboardings
    .mockResolvedValueOnce([applied, andesCapital])
    .mockRejectedValueOnce(new DexClientError('http', 'Forbidden', { status: 403 }))
    .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }))
    .mockResolvedValue([applied, andesCapital]);
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  show();
  const navigation = within(await within(screen.getByRole('banner')).findByRole('navigation', { name: 'Operator' }));
  await clickButton(andesCapital.application.legalName);
  await navigation.findByRole('button', { name: 'Onboarding (1)' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(andesCapital.application.legalName);
  const listsNoOnboarding = () =>
    [applied, andesCapital].every(({ application }) => screen.queryAllByText(application.legalName).length === 0) &&
    screen.queryByText('passport.pdf') === null;

  // The Onboarding tab stays mounted while hidden, so its count and its application follow the refusal there too.
  fireEvent.click(navigation.getByRole('button', { name: 'Pools' }));
  await screen.findByRole('heading', { level: 1, name: 'Pools' });
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText(/Forbidden/);
  await navigation.findByRole('button', { name: 'Onboarding' });
  expect(listsNoOnboarding()).toBe(true);

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText(/The venue is down/);
  expect(navigation.getByRole('button', { name: 'Onboarding' })).toBeDefined();
  expect(listsNoOnboarding()).toBe(true);
  fireEvent.click(navigation.getByRole('button', { name: 'Onboarding' }));
  expect(screen.getByRole('button', { name: 'All onboardings' })).toBeDefined();
  expect(listsNoOnboarding()).toBe(true);

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByRole('heading', { level: 1, name: andesCapital.application.legalName });
  expect(screen.getByText('passport.pdf')).toBeDefined();
  expect(navigation.getByRole('button', { name: 'Onboarding (1)' })).toBeDefined();
});

it('gives the DVV a read-only catalogue and closes the review queue on sign-out', async () => {
  const { client, show, emit } = setup(createSignedInState('dvv-subject'));
  client.loadProfile.mockResolvedValue({ ...trader, role: 'DVV', partyId: 'dvv', displayName: 'DVV' });
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  client.governance.listPoolProposalReviews.mockResolvedValue([]);
  show();
  await screen.findByRole('heading', { name: bitcoinPool.name });
  const tabs = within(screen.getByRole('navigation', { name: 'DVV' }));
  expect(tabs.getAllByRole('button').map((tab) => [tab.textContent, tab.getAttribute('aria-current')])).toEqual([
    ['Pools', 'page'],
    ['Pool proposals', null],
  ]);
  expect(screen.queryByRole('button', { name: /Connect wallet|View pool|Pause pool|New pool/ })).toBeNull();
  expect(client.governance.listPoolProposalReviews).not.toHaveBeenCalled();
  fireEvent.click(tabs.getByRole('button', { name: 'Pool proposals' }));
  await screen.findByText('No pending proposals.');
  expect(screen.queryByRole('heading', { name: bitcoinPool.name })).toBeNull();
  expect(client.admin.listPoolProposals).not.toHaveBeenCalled();
  expect(client.admin.listOnboardings).not.toHaveBeenCalled();
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.queryByRole('navigation', { name: 'DVV' })).toBeNull();
  expect(screen.queryByText('No pending proposals.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeDefined();
});

it.each([
  [
    'an unconfirmed',
    'Not started',
    'Unconfirmed',
    'Not started',
    /starts only after Canton confirms the lock/,
    { status: 'pending' },
  ],
  [
    'a queued',
    'Queued',
    'Lock confirmed',
    'Queued',
    /waits for its settlement attempt/,
    { status: 'confirmed', result: { outcome: 'queued' } },
  ],
  [
    'a deferred',
    'Deferred',
    'Lock confirmed',
    'Deferred (BelowMinLpOut), 1 of 3',
    /^The pool cannot settle it within the signed limits at its current state yet\. The DEX tries again on /,
    { status: 'confirmed', result: deferredResult },
  ],
  [
    'a settled',
    'Settled',
    'Lock confirmed',
    'Settled',
    /^Deposited 0\.25 dCBTC \+ 100\.5 cUSDC for 3\.25 LP on /,
    { status: 'confirmed', result: settledResult },
  ],
  [
    'a skipped',
    'Not settled',
    'Funds returned',
    'Not settled (BelowMinLpOut), funds returned',
    'The pool price moved beyond the signed limits.',
    {
      status: 'confirmed',
      result: { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut', funds: 'returned' },
    },
  ],
] as const)(
  'shows %s deposit as %s with %s and the result %s to the operator after retry',
  async (_label, badge, holding, settlement, note, state) => {
    const { client, show } = operatorSetup();
    const list = client.depositRequests.listDepositRequests
      .mockRejectedValueOnce(new Error('Requests unavailable'))
      .mockResolvedValue({
        ...createRequestPage('deposit-a'),
        items: [{ ...createDepositRequest('deposit-a'), ...state }],
      });
    show();
    await clickButton('Deposits');
    await screen.findByText('Requests unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    const table = within(await screen.findByRole('table', { name: 'Deposit requests' }));
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]?.[0]?.cursor).toBeUndefined();
    const poolCell = await table.findByRole('cell', { name: bitcoinPool.name });
    expect(table.getByTitle('trader::party').textContent).toBe('trader…arty');
    expect(table.getByText('0.25 dCBTC')).toBeDefined();
    expect(table.getByText('100.5 cUSDC')).toBeDefined();
    expect(table.getByText(badge)).toBeDefined();
    expect(table.getByText(holding)).toBeDefined();
    fireEvent.click(poolCell);
    const dialog = within(screen.getByRole('dialog', { name: 'Deposit request deposit-a' }));
    expect(dialog.getByText(holding)).toBeDefined();
    expect(dialog.getByText(settlement)).toBeDefined();
    expect(dialog.getByText(note)).toBeDefined();
    expect(dialog.getByText(/^Created/)).toBeDefined();
    expect(dialog.getByText('deposit-a')).toBeDefined();
    expect(dialog.getByText('trader::party')).toBeDefined();
    expect(dialog.getByText(trader.accountId)).toBeDefined();
    expect(dialog.getByText(bitcoinPool.poolId)).toBeDefined();
    fireEvent.click(dialog.getByRole('button', { name: /close/i }));
    expect(client.pools.listPools).not.toHaveBeenCalled();
  },
);

/** Opens the operator's pool from the catalogue and returns its page header, where its pause is. */
async function openOperatorPool(name: string) {
  await clickButton('Pools');
  await clickButton(`View pool ${name}`);
  const header = (await screen.findByRole('heading', { level: 1, name })).closest('header');
  if (!header) throw new Error(`Expected the page header of ${name}`);
  return within(header);
}

it('asks the operator to confirm a pause on the pool page and lets them resume directly', async () => {
  const { client, show } = operatorSetup();
  const { poolId, name } = bitcoinPool;
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  client.admin.pausePool.mockImplementation(() => {
    client.pools.listPools.mockResolvedValue([{ ...bitcoinPool, paused: true }]);
    return Promise.resolve({ poolId, paused: true });
  });
  client.admin.resumePool.mockImplementation(() => {
    client.pools.listPools.mockResolvedValue([bitcoinPool]);
    return Promise.resolve({ poolId, paused: false });
  });
  show();
  const header = await openOperatorPool(name);
  expect(header.getByText(poolRunningLabel)).toBeDefined();

  fireEvent.click(header.getByRole('button', { name: `Pause pool ${name}` }));
  const dialog = within(screen.getByRole('dialog', { name: `Pause ${name}?` }));
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  expect(client.admin.pausePool).not.toHaveBeenCalled();
  fireEvent.click(header.getByRole('button', { name: `Pause pool ${name}` }));
  await clickButton('Confirm pause');
  await header.findByText(poolPausedBadgeLabel);
  fireEvent.click(header.getByRole('button', { name: `Resume pool ${name}` }));
  await header.findByText(poolRunningLabel);
  expect(client.admin.pausePool).toHaveBeenCalledExactlyOnceWith(poolId);
  expect(client.admin.resumePool).toHaveBeenCalledExactlyOnceWith(poolId);
});

it('drops a pending pause confirmation once the pool is paused elsewhere, so a resume does not reopen it', async () => {
  const { client, show } = operatorSetup();
  const { name } = bitcoinPool;
  client.pools.listPools.mockResolvedValue([bitcoinPool]);
  client.admin.resumePool.mockImplementation(() => {
    client.pools.listPools.mockResolvedValue([bitcoinPool]);
    return Promise.resolve({ poolId: bitcoinPool.poolId, paused: false });
  });
  show();
  const header = await openOperatorPool(name);

  fireEvent.click(header.getByRole('button', { name: `Pause pool ${name}` }));
  expect(screen.getByRole('dialog', { name: `Pause ${name}?` })).toBeDefined();
  client.pools.listPools.mockResolvedValue([{ ...bitcoinPool, paused: true }]);
  fireEvent(document, new Event('visibilitychange'));
  await header.findByText(poolPausedBadgeLabel);
  expect(screen.queryByRole('dialog')).toBeNull();

  fireEvent.click(header.getByRole('button', { name: `Resume pool ${name}` }));
  await header.findByText(poolRunningLabel);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(client.admin.pausePool).not.toHaveBeenCalled();
});

it('shows no pause and offers no action while the operator’s pool list fails to reload', async () => {
  const { client, show } = operatorSetup();
  const { name } = bitcoinPool;
  client.pools.listPools.mockResolvedValue([{ ...bitcoinPool, spotPrice: '100000' }]);
  client.admin.pausePool.mockImplementation(() => {
    client.pools.listPools.mockRejectedValue(new Error('Venue unavailable'));
    return Promise.resolve({ poolId: bitcoinPool.poolId, paused: true });
  });
  show();
  const header = await openOperatorPool(name);
  const overview = within(screen.getByRole('tabpanel', { name: 'Overview' }));
  expect(overview.getByText('100,000.00')).toBeDefined();

  fireEvent.click(header.getByRole('button', { name: `Pause pool ${name}` }));
  await clickButton('Confirm pause');
  await header.findByText(poolStatusUnavailableLabel);
  expect(overview.queryByText('100,000.00')).toBeNull();
  expect(header.getByRole<HTMLButtonElement>('button', { name: `Pause pool ${name}` }).disabled).toBe(true);
});

it('abbreviates IDs in the operator list and shows them in full in the details', async () => {
  const { client, show } = operatorSetup();
  const requestId = 'eab1c76f-4d2a-4b8e-9c3f-0a1b2c4be535';
  const traderAccountId = '81369ab5-f775-4120-8d1e-6a2b3c8c05ad';
  const partyId = 'dex_bob::1220abcde0123456789abcdef0123456789';
  client.depositRequests.listDepositRequests.mockResolvedValue({
    ...createRequestPage(requestId),
    items: [{ ...createDepositRequest(requestId), traderAccountId, partyId }],
  });
  show();
  await clickButton('Deposits');
  const table = within(await screen.findByRole('table', { name: 'Deposit requests' }));
  expect(table.getAllByRole('columnheader').map(({ textContent }) => textContent)).toEqual([
    'Request',
    'Pool',
    'Amounts',
    'Settlement',
    'Created',
    'Details',
  ]);
  expect(table.getByTitle(requestId).textContent).toBe('eab1…e535');
  expect(table.getByTitle(partyId).textContent).toBe('dex_bob…6789');
  fireEvent.click(table.getByRole('button', { name: 'Details for request eab1…e535' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Deposit request eab1…e535' }));
  expect(dialog.getByText(requestId)).toBeDefined();
  expect(dialog.getByText(traderAccountId)).toBeDefined();
  expect(dialog.getByText(partyId)).toBeDefined();
});

it('sends explicit searches, appends a page, and refreshes the first page of the active search', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.listDepositRequests
    .mockResolvedValueOnce(createRequestPage('initial', 'initial-cursor'))
    .mockResolvedValueOnce(createRequestPage('search-first', 'search-cursor'))
    .mockResolvedValueOnce(createRequestPage('search-next'))
    .mockResolvedValueOnce(createRequestPage('refreshed'))
    .mockResolvedValueOnce(createRequestPage('all-requests'));
  show();
  await clickButton('Deposits');
  await screen.findByRole('button', requestDetails('initial'));
  const search = () => screen.getByRole('searchbox', { name: 'Search requests' });
  fireEvent.change(search(), { target: { value: 'cbtc' } });
  expect(list).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByRole('button', requestDetails('search-first'));
  expect(list.mock.calls[1]?.[0]).toMatchObject({ search: 'cbtc' });
  expect(list.mock.calls[1]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', requestDetails('initial'))).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', requestDetails('search-next'));
  expect(list.mock.calls[2]?.[0]).toMatchObject({ search: 'cbtc', cursor: 'search-cursor' });
  expect(screen.getAllByRole('button', { name: /^Details for request / }).map(({ title }) => title)).toEqual([
    'search-first',
    'search-next',
  ]);
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

  fireEvent.change(search(), { target: { value: 'unsubmitted edit' } });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('button', requestDetails('refreshed'));
  expect(list.mock.calls[3]?.[0]).toMatchObject({ search: 'cbtc' });
  expect(list.mock.calls[3]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', requestDetails('search-first'))).toBeNull();
  expect(screen.queryByRole('button', requestDetails('search-next'))).toBeNull();

  fireEvent.change(search(), { target: { value: '' } });
  expect(list).toHaveBeenCalledTimes(4);
  fireEvent.submit(screen.getByRole('search', { name: 'Deposit requests' }));
  await screen.findByRole('button', requestDetails('all-requests'));
  expect(list).toHaveBeenCalledTimes(5);
  expect(list.mock.calls[4]?.[0]?.search).toBeUndefined();
  expect(list.mock.calls[4]?.[0]?.cursor).toBeUndefined();
});

it('retries a transient page failure with the same cursor and restarts after the cursor expires', async () => {
  const { client, show } = operatorSetup();
  const list = client.depositRequests.listDepositRequests
    .mockResolvedValueOnce(createRequestPage('previous', 'page-cursor'))
    .mockRejectedValueOnce(new Error('Next page unavailable'))
    .mockRejectedValueOnce(new DexClientError('http', 'Cursor expired', { status: 400 }))
    .mockResolvedValueOnce(createRequestPage('restarted'));
  show();
  await clickButton('Deposits');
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
  const list = client.depositRequests.listDepositRequests
    .mockResolvedValueOnce({
      items: [createDepositRequest('gold-revoked', goldPool.poolId), createDepositRequest('btc-retained')],
      nextCursor: 'page-cursor',
      pools: [bitcoinPool, goldPool],
    })
    .mockResolvedValueOnce(createRequestPage('btc-appended'))
    .mockRejectedValueOnce(new DexClientError('http', 'Access denied', { status: 403 }))
    .mockRejectedValueOnce(new Error('Service unavailable'));
  show();
  await clickButton('Deposits');
  await screen.findByRole('button', requestDetails('gold-revoked'));
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', requestDetails('btc-appended'));
  expect(screen.getByRole('button', requestDetails('btc-retained'))).toBeDefined();
  expect(screen.queryByRole('button', requestDetails('gold-revoked'))).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('Access denied');
  expect(screen.queryByRole('button', requestDetails('btc-retained'))).toBeNull();
  expect(screen.queryByRole('button', requestDetails('btc-appended'))).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Service unavailable');
  expect(list.mock.calls[3]?.[0]?.cursor).toBeUndefined();
  expect(screen.queryByRole('button', requestDetails('btc-appended'))).toBeNull();
});

it('keeps the operator list idle on focus, tab visibility changes, and elapsed time', async () => {
  vi.useFakeTimers();
  const { client, show } = operatorSetup();
  client.depositRequests.listDepositRequests.mockResolvedValue(createRequestPage('deposit-a'));
  const { unmount } = show();
  try {
    await act(async () => {});
    expect(client.depositRequests.listDepositRequests).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Deposits' }));
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: 'Details for request deposit-a' })).toBeDefined();
    expect(client.depositRequests.listDepositRequests).toHaveBeenCalledOnce();

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    await act(async () => {
      visibility.mockReturnValue('hidden');
      fireEvent(document, new Event('visibilitychange'));
      visibility.mockReturnValue('visible');
      fireEvent(document, new Event('visibilitychange'));
      fireEvent(window, new Event('focus'));
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(client.depositRequests.listDepositRequests).toHaveBeenCalledOnce();
    expect(client.pools.listPools).not.toHaveBeenCalled();
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

it('aborts a request list read when the operator leaves the section', async () => {
  const { client, show } = operatorSetup();
  const pending = Promise.withResolvers<DepositRequestPage>();
  const list = client.depositRequests.listDepositRequests
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(createRequestPage('new-section'));
  show();
  await clickButton('Deposits');
  await waitFor(() => {
    expect(list).toHaveBeenCalledOnce();
  });
  fireEvent.submit(screen.getByRole('search', { name: 'Deposit requests' }));
  expect(list).toHaveBeenCalledOnce();
  const signal = list.mock.calls[0]?.[0]?.signal;
  expect(signal?.aborted).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Onboarding' }));
  expect(signal?.aborted).toBe(true);

  await clickButton('Deposits');
  await screen.findByRole('button', requestDetails('new-section'));
  await resolveInAct(pending, createRequestPage('old-section'));
  expect(screen.queryByRole('button', requestDetails('old-section'))).toBeNull();
});

it('closes open request details when it can no longer verify the operator profile', async () => {
  const { client, show } = operatorSetup();
  client.depositRequests.listDepositRequests.mockResolvedValue(createRequestPage('deposit-b'));
  show();
  await clickButton('Deposits');
  fireEvent.click(await screen.findByRole('button', { name: 'Details for request deposit-b' }));
  expect(screen.getByRole('dialog')).toBeDefined();

  client.loadProfile.mockRejectedValueOnce(new Error('Profile unavailable'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Profile unavailable');
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Deposits' });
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
  await screen.findByRole('heading', { name: 'Onboardings' });
  expect(screen.queryByRole('form', { name: 'Deposit' })).toBeNull();
  expect(client.depositRequests.listDepositRequests).not.toHaveBeenCalled();
});

it('opens the pools from the navbar and keeps the application draft behind them', async () => {
  const { client, show } = setup(createSignedInState('trader-subject'));
  client.loadProfile.mockResolvedValue(trader);
  client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
  // Before the onboarding ends, the venue lists the pools without access and refuses to read the positions.
  client.pools.listPools.mockResolvedValue([{ ...createPoolForTest('btc-pool', 'dCBTC'), hasPoolAccess: false }]);
  const partyRequired = new DexClientError('http', 'Verify your party before you continue', {
    status: 409,
    problem: { code: 'PARTY_REQUIRED' },
  });
  client.positions.listPositions.mockRejectedValue(partyRequired);
  show();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Trader draft' },
  });
  fireEvent.click(screen.getByRole('link', { name: 'Pools' }));
  const card = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  await waitFor(() => {
    expect(card.queryByText('Loading…')).toBeNull();
  });
  expect(client.positions.listPositions).toHaveBeenCalledOnce();
  expect(card.getByText('Access required')).toBeDefined();
  expect(screen.queryByText('Could not load your position')).toBeNull();
  expect(screen.queryByText(partyRequired.message)).toBeNull();

  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Legal name' })).value).toBe('Trader draft');
});

it.each([
  ['dCBTC', '0.2', '100.5', 'Insufficient dCBTC balance. Available: 0.2.'],
  ['cUSDC', '0.25', '100', 'Insufficient cUSDC balance. Available: 100.'],
])('blocks deposit review when the quote needs more %s than available', async (_symbol, base, quote, message) => {
  const { client, show } = depositSetup();
  client.faucet.listBalances.mockResolvedValue([
    createBalanceForTest('dCBTC', base),
    createBalanceForTest('cUSDC', quote),
  ]);
  show();
  await openBitcoinPool();
  await selectTab('Deposit');
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25' } });
  await screen.findByText(message);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review deposit' }).disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Deposit' }));
  expect(screen.queryByRole('form', { name: 'Review deposit' })).toBeNull();
});

it('quotes the edited side and shows the exact amounts and limits before preparing a deposit', async () => {
  const { client, reviewDeposit, wallet } = depositSetup();
  await reviewDeposit();
  await screen.findByRole('heading', { name: 'Review deposit' });
  expect(screen.getByText('0.25 dCBTC')).toBeDefined();
  expect(screen.getByText('100.5 cUSDC')).toBeDefined();
  expect(screen.getByText('3.25 LP')).toBeDefined();
  expect(screen.getByText('3.23375 LP')).toBeDefined();
  expect(within(screen.getByRole('form', { name: 'Review deposit' })).getByText('0.5%')).toBeDefined();
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();

  await clickButton('Edit amounts');
  await screen.findByDisplayValue('100.5');
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25 ' } });
  await screen.findByDisplayValue('100.5');
  client.depositRequests.quoteDeposit.mockRejectedValue(new Error('Quote unavailable'));
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '120' } });
  const amounts = within(screen.getByRole('form', { name: 'Deposit' }));
  fireEvent.click(amounts.getByRole('button', { name: '1%' }));
  expect(amounts.getByRole('button', { name: '1%' }).getAttribute('aria-pressed')).toBe('true');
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
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103LiquidityRequest')
    .mockResolvedValue(undefined);
  connection.setSnapshot({ snapSession: null, cip103Wallet });
  client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Deposit settled.');
  const requestId = client.depositRequests.prepareDeposit.mock.calls[0]?.[0];
  expect(cip103Wallet.reserve).toHaveBeenCalledBefore(client.depositRequests.prepareDeposit);
  expect(approve).toHaveBeenCalledOnce();
  expect(approve.mock.lastCall?.slice(1, 3)).toEqual([expect.objectContaining({ kind: 'deposit' }), partyId]);
  expect(client.depositRequests.reconcileDeposit).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(client.depositRequests.submitDeposit).not.toHaveBeenCalled();
});

async function loseDepositApproval() {
  const { client, reviewDeposit, connection } = depositSetup('cip103');
  connection.setSnapshot({ snapSession: null, cip103Wallet: createCip103WalletForTest() });
  vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103LiquidityRequest').mockImplementation(
    (_wallet, _request, _partyId, onBeforeApproval) => {
      onBeforeApproval();
      return Promise.reject(new Error('Wallet Gateway unavailable'));
    },
  );
  client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('pending'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Wallet Gateway unavailable');
  expect(screen.getByText(/the request expires and you can review a new quote/)).toBeDefined();
  return { client, connection, requestId: client.depositRequests.prepareDeposit.mock.calls[0]?.[0] ?? '' };
}

it.each(['manually', 'automatically'])(
  'rechecks an uncertain deposit %s until the venue reports expiry',
  async (mode) => {
    if (mode === 'automatically') vi.useFakeTimers({ shouldAdvanceTime: true });
    const { client, requestId } = await loseDepositApproval();
    client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('expired'));
    if (mode === 'automatically') await act(() => vi.advanceTimersByTimeAsync(30_000));
    else await clickButton('Check status');
    await screen.findByText('The deposit preparation expired. Review a new quote.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign deposit request' }).disabled).toBe(true);
    expect(client.depositRequests.reconcileDeposit.mock.calls).toEqual([[requestId], [requestId]]);
  },
);

it('clears a restored deposit and its activity when a reconnected Gateway reports rejection during a check', async () => {
  const { client, connection, requestId } = await loseDepositApproval();
  act(() => {
    connection.setSnapshot({ cip103Wallet: null });
  });
  const check = Promise.withResolvers<LiquidityRequestStatus>();
  client.depositRequests.reconcileDeposit.mockReturnValueOnce(check.promise);
  await leaveAndReopenBitcoinPool();
  await selectTab('Deposit');
  await screen.findByRole('button', { name: 'Check status' });
  const cip103Wallet = createCip103WalletForTest();
  act(() => {
    connection.setSnapshot({ cip103Wallet });
  });
  expect(cip103Wallet.watchRejection).toHaveBeenCalledWith(requestId, expect.any(Function));
  act(() => cip103Wallet.watchRejection.mock.lastCall?.[1]());
  await resolveInAct(check, { outcome: 'pending', requestId });
  await screen.findByRole('button', { name: 'Review deposit' });
  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  await selectTab('Deposits');
  await screen.findByText('No deposits recorded in this browser.');
  expect(client.depositRequests.prepareDeposit).toHaveBeenCalledOnce();
});

it.each([
  ['rejects it', createUserRejection(), false],
  ['fails it', new Error('The transaction failed after the wallet approved it.'), true],
])(
  'keeps a deposit pending only while it may reach Canton when the CIP-0103 wallet %s after its window closed',
  async (_case, failure, mayHaveReachedCanton) => {
    const { client, reviewDeposit, connection } = depositSetup('cip103');
    connection.setSnapshot({ snapSession: null, cip103Wallet: createCip103WalletForTest() });
    let reportLateFailure: ((reason: Error) => void) | undefined;
    vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103LiquidityRequest').mockImplementation(
      (_wallet, _request, _partyId, onBeforeApproval, onLateFailure) => {
        onBeforeApproval();
        reportLateFailure = onLateFailure;
        return Promise.resolve();
      },
    );
    const check = Promise.withResolvers<undefined>();
    client.depositRequests.reconcileDeposit.mockImplementation(async (requestId) => {
      await check.promise;
      return createStatusReply('pending')(requestId);
    });
    await reviewDeposit();
    await clickButton('Sign deposit request');
    await waitFor(() => {
      expect(client.depositRequests.reconcileDeposit).toHaveBeenCalledOnce();
    });
    await act(async () => {
      reportLateFailure?.(failure);
      check.resolve(undefined);
      await check.promise;
    });

    await screen.findByText(failure.message);
    expect({
      checkStatus: screen.queryByRole('button', { name: 'Check status' }) !== null,
      signAgain: screen.queryByRole('button', { name: 'Sign deposit request' }) !== null,
    }).toEqual({ checkStatus: mayHaveReachedCanton, signAgain: !mayHaveReachedCanton });
  },
);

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
  await screen.findByRole('navigation', { name: 'Trader navigation' });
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
  await selectTab('Deposit');
  await screen.findByText('Deposit settled.');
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
    return createStatusReply('confirmed')(requestId);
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
  expect(screen.queryByRole('form', { name: 'Deposit' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(within(await screen.findByRole('status')).getByText('Request reference')).toBeDefined();
  expect(submit).toHaveBeenCalledOnce();
});

it('checks the original deposit as soon as the trader returns after navigating away during submission', async () => {
  const { client, reviewDeposit, wallet } = depositSetup();
  const pending = Promise.withResolvers<undefined>();
  const submit = client.depositRequests.submitDeposit.mockImplementationOnce(async (requestId) => {
    await pending.promise;
    return createStatusReply('confirmed')(requestId);
  });
  client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByRole('button', { name: 'Check status' });
  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  await screen.findByRole('heading', { name: 'Balances' });
  await resolveInAct(pending, undefined);

  await openBitcoinPool();
  await selectTab('Deposit');
  await screen.findByText('Deposit settled.');
  expect(client.depositRequests.reconcileDeposit).toHaveBeenCalledExactlyOnceWith(submit.mock.calls[0]?.[0]);
  expect(wallet.signDeposit).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledOnce();
});

/** Makes the next read of the pools return new reserves, and returns the reserves that the pool summary shows. */
function changeReserves(client: ReturnType<typeof depositSetup>['client']) {
  client.pools.listPools.mockResolvedValue([
    {
      ...bitcoinPool,
      reserves: { baseReserve: '10.25', quoteReserve: '4100.5', lpTokenSupply: '203.25', lockedSupply: '1' },
    },
  ]);
  const summary = within(screen.getByRole('group', { name: 'Pool summary' }));
  return () =>
    ['dCBTC reserve', 'cUSDC reserve'].map((term) => summary.getByText(term).nextElementSibling?.textContent);
}

it('shows what a settled deposit moved and reloads the position and the reserves', async () => {
  const { client, reviewDeposit } = depositSetup();
  client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed'));
  await reviewDeposit();
  const readReserves = changeReserves(client);
  const positionReads = client.positions.listPositions.mock.calls.length;
  await clickButton('Sign deposit request');
  await screen.findByText('Deposit settled.');
  expect(screen.getByText('0.25 dCBTC + 100.5 cUSDC')).toBeDefined();
  expect(screen.getByText('3.25 LP')).toBeDefined();
  await waitFor(() => {
    expect(client.positions.listPositions).toHaveBeenCalledTimes(positionReads + 1);
    expect(readReserves()).toEqual(['10.25 dCBTC', '4,100.5 cUSDC']);
  });
  expect(client.depositRequests.reconcileDeposit).not.toHaveBeenCalled();
});

it('follows a deposit the pool did not settle through a failed check until its funds are back, then reloads the position', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { client, reviewDeposit } = depositSetup();
    const skipped = { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut' } as const;
    client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed', { outcome: 'queued' }));
    const reconcile = client.depositRequests.reconcileDeposit
      .mockImplementationOnce(createStatusReply('confirmed', { ...skipped, funds: 'returning' }))
      .mockRejectedValueOnce(new Error('Venue unavailable'))
      .mockImplementation(createStatusReply('confirmed', { ...skipped, funds: 'returned' }));
    await reviewDeposit();
    const positionReads = client.positions.listPositions.mock.calls.length;
    await clickButton('Sign deposit request');
    await screen.findByText(queuedDepositMessage);
    expect(reconcile).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Returning your funds…');
    expect(
      screen.getByText('Deposit request not settled. The pool price moved beyond the signed limits.'),
    ).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Venue unavailable');
    expect(screen.getByText('Returning your funds…')).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Your funds are back in your wallet.');
    expect(screen.queryByText('Venue unavailable')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(5 * RESULT_POLL_MS));
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(client.positions.listPositions).toHaveBeenCalledTimes(positionReads + 1);
  } finally {
    vi.useRealTimers();
  }
});

it('follows a deposit the dry run deferred until the pool settles it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { client, reviewDeposit } = depositSetup();
    client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed', deferredResult));
    const reconcile = client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
    await reviewDeposit();
    await clickButton('Sign deposit request');
    await screen.findByText(
      /^Deposit request deferred\. The pool cannot settle it within the signed limits at its current state yet\. The DEX tries again on .+\. Your funds stay locked meanwhile\.$/,
    );

    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Deposit settled.');
    expect(reconcile).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

async function leaveAndReopenBitcoinPool() {
  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  await screen.findByRole('heading', { name: 'Balances' });
  await openBitcoinPool();
}

it('resumes following a queued deposit when the trader returns to the pool', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { client, reviewDeposit } = depositSetup();
    client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed', { outcome: 'queued' }));
    const reconcile = client.depositRequests.reconcileDeposit
      .mockImplementationOnce(createStatusReply('confirmed', { outcome: 'queued' }))
      .mockImplementation(createStatusReply('confirmed'));
    await reviewDeposit();
    await clickButton('Sign deposit request');
    await screen.findByText(queuedDepositMessage);

    await leaveAndReopenBitcoinPool();
    await selectTab('Deposit');
    await screen.findByText(queuedDepositMessage);
    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Deposit settled.');
    expect(reconcile).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('offers a new deposit only once the recorded one is final', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const { client, reviewDeposit } = depositSetup();
    client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed', { outcome: 'queued' }));
    client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
    await reviewDeposit();
    await clickButton('Sign deposit request');
    await screen.findByText(queuedDepositMessage);
    expect(screen.queryByRole('button', { name: 'New deposit' })).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(RESULT_POLL_MS));
    await screen.findByText('Deposit settled.');
    await clickButton('New deposit');
    await screen.findByRole('heading', { name: 'Deposit' });
  } finally {
    vi.useRealTimers();
  }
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
  await screen.findByRole('heading', { name: 'Deposit' });
  const requestId = client.depositRequests.prepareDeposit.mock.calls[0]?.[0];
  expect(wallet.signDeposit.mock.calls.map(([preparation]) => preparation.requestId)).toEqual([requestId, requestId]);
});

function withdrawalSetup(walletKind: 'snap' | 'cip103' = 'snap') {
  const { client, ...setup } = depositSetup(walletKind);
  client.positions.listPositions.mockResolvedValue([
    {
      poolId: bitcoinPool.poolId,
      lpAvailable: '3',
      lpLocked: '0',
      share: '0.02',
      redemption: { baseAmount: '0.3', quoteAmount: '120' },
    },
  ]);
  setup.wallet.signWithdrawal.mockResolvedValue({ signature: 'signed', fingerprint: signer.fingerprint });
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve({
      input,
      stateCid: 'state',
      baseAmount: '0.2',
      quoteAmount: '80',
      minBaseOut: '0.199',
      minQuoteOut: '79.6',
      baseDecimals: 8,
      quoteDecimals: 6,
      settlementDeadline: '2030-12-03T14:00:00Z',
    }),
  );
  // The UI forwards the preparation to its wallet adapter, which has its own command tests.
  vi.mocked(client.withdrawalRequests.prepareWithdrawal, { partial: true }).mockImplementation((requestId, quote) =>
    Promise.resolve({ outcome: 'prepared', wallet: walletKind, requestId, quote }),
  );
  async function reviewWithdrawal() {
    setup.show();
    await openBitcoinPool();
    await selectTab('Withdraw');
    await screen.findByText('3 LP available');
    fireEvent.change(screen.getByRole('textbox', { name: 'Redeem LP tokens' }), { target: { value: '2' } });
    await screen.findByText('0.2 dCBTC + 80 cUSDC');
    await clickButton('Review withdrawal');
    await screen.findByRole('heading', { name: 'Review withdrawal' });
  }
  return { ...setup, client, reviewWithdrawal };
}

it('limits Max and withdrawal review to a single unlocked LP holding', async () => {
  const { client, show } = withdrawalSetup();
  client.faucet.listBalances.mockResolvedValue([createBalanceForTest(bitcoinPool.lpSymbol, '3', '2')]);
  show();
  await openBitcoinPool();
  await selectTab('Withdraw');
  await screen.findByText('3 LP available');
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.change(input, { target: { value: '3' } });
  await screen.findByText('Use at most 2 LP from one unlocked holding.');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(true);
  await clickButton('Max');
  expect(input.value).toBe('2');
  await screen.findByText('0.2 dCBTC + 80 cUSDC');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(false);
});

it('signs the reviewed withdrawal with the Snap wallet, reports what it paid out and reloads the position and the reserves', async () => {
  const { client, wallet, partyId, reviewWithdrawal } = withdrawalSetup();
  const settled = { ...settledResult, baseAmount: '0.2', quoteAmount: '80', lpAmount: '2' };
  client.withdrawalRequests.submitWithdrawal.mockImplementation(createStatusReply('confirmed', settled));
  await reviewWithdrawal();
  expect(screen.getByText('0.199 dCBTC + 79.6 cUSDC')).toBeDefined();
  const readReserves = changeReserves(client);
  const positionReads = client.positions.listPositions.mock.calls.length;
  await clickButton('Sign withdrawal request');
  await screen.findByText('Withdrawal settled.');
  expect(screen.getByText('2 LP')).toBeDefined();
  expect(screen.getByText('0.2 dCBTC + 80 cUSDC')).toBeDefined();
  await waitFor(() => {
    expect(client.positions.listPositions).toHaveBeenCalledTimes(positionReads + 1);
    expect(readReserves()).toEqual(['10.25 dCBTC', '4,100.5 cUSDC']);
  });
  const [requestId, quote] = client.withdrawalRequests.prepareWithdrawal.mock.calls[0] ?? [];
  expect(quote?.input).toEqual({ poolId: bitcoinPool.poolId, lpAmount: '2', toleranceBps: 50 });
  expect(wallet.signWithdrawal.mock.lastCall?.slice(1)).toEqual([quote, partyId, 0]);
  expect(client.withdrawalRequests.submitWithdrawal).toHaveBeenCalledExactlyOnceWith(requestId, {
    signature: 'signed',
  });
  expect(wallet.signDeposit).not.toHaveBeenCalled();
});

it('asks the linked CIP-0103 wallet to submit before confirming the withdrawal with the backend', async () => {
  const { client, connection, partyId, reviewWithdrawal } = withdrawalSetup('cip103');
  const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
  const approve = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103LiquidityRequest')
    .mockResolvedValue(undefined);
  connection.setSnapshot({ snapSession: null, cip103Wallet });
  client.withdrawalRequests.reconcileWithdrawal.mockImplementation(createStatusReply('confirmed'));
  await reviewWithdrawal();
  await clickButton('Sign withdrawal request');
  await screen.findByText('Withdrawal settled.');
  const requestId = client.withdrawalRequests.prepareWithdrawal.mock.calls[0]?.[0];
  expect(approve).toHaveBeenCalledOnce();
  expect(approve.mock.lastCall?.slice(1, 3)).toEqual([expect.objectContaining({ kind: 'withdrawal' }), partyId]);
  expect(client.withdrawalRequests.reconcileWithdrawal).toHaveBeenCalledExactlyOnceWith(requestId);
  expect(client.withdrawalRequests.submitWithdrawal).not.toHaveBeenCalled();
});

it.each([
  ['deposit', 'Deposit', 'Deposits', 'Deposit request'],
  ['withdrawal', 'Withdraw', 'Withdrawals', 'Withdrawal request'],
] as const)(
  'finishes a Snap %s in its hidden tab and lists it only in the Account activity of its account',
  async (kind, tab, activityTab, label) => {
    const { client, wallet, emit, reviewDeposit, reviewWithdrawal } = withdrawalSetup();
    const { depositRequests: deposits, withdrawalRequests: withdrawals } = client;
    deposits.submitDeposit.mockImplementation(createStatusReply('confirmed'));
    deposits.reconcileDeposit.mockImplementation(createStatusReply('confirmed'));
    withdrawals.submitWithdrawal.mockImplementation(createStatusReply('confirmed'));
    withdrawals.reconcileWithdrawal.mockImplementation(createStatusReply('confirmed'));
    const signature = Promise.withResolvers<{ signature: string; fingerprint: string }>();
    const sign = kind === 'deposit' ? wallet.signDeposit : wallet.signWithdrawal;
    sign.mockReturnValueOnce(signature.promise);
    const submit = kind === 'deposit' ? deposits.submitDeposit : withdrawals.submitWithdrawal;
    await (kind === 'deposit' ? reviewDeposit() : reviewWithdrawal());
    await clickButton(`Sign ${kind} request`);
    await waitFor(() => {
      expect(sign).toHaveBeenCalledOnce();
    });
    const operationTab = screen.getByRole('tab', { name: tab });
    operationTab.focus();
    fireEvent.keyDown(operationTab, { key: 'Home' });
    const swapTab = screen.getByRole('tab', { name: 'Swap' });
    await waitFor(() => {
      expect(swapTab).toBe(document.activeElement);
    });

    await resolveInAct(signature, { signature: 'signed', fingerprint: signer.fingerprint });
    await screen.findByText(kind === 'deposit' ? 'Deposit settled.' : 'Withdrawal settled.');
    expect(document.activeElement).toBe(swapTab);
    expect(sign).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    const requestId = submit.mock.calls[0]?.[0] ?? '';

    fireEvent.click(screen.getByRole('link', { name: 'Account' }));
    await selectTab(activityTab);
    const details = await openRequestDetails(requestId);
    expect(await details.findByText('Settled')).toBeDefined();
    expect(details.getByRole('heading', { level: 2 }).textContent).toContain(label);
    // The status names no pool, so the pool and its symbols come from this browser's record of the request.
    expect(details.getByText('dCBTC/cUSDC')).toBeDefined();
    expect(details.getByText(bitcoinPool.poolId)).toBeDefined();
    expect(details.getByText(/0\.25 dCBTC \+ 100\.5 cUSDC/)).toBeDefined();
    closeRequestDetails();
    expect(deposits.listDepositRequests).not.toHaveBeenCalled();
    expect(withdrawals.listWithdrawalRequests).not.toHaveBeenCalled();

    client.loadProfile.mockResolvedValue({ ...trader, accountId: 'account-b', displayName: 'Trader B' });
    act(() => {
      emit(createSignedInState('subject-b'));
    });
    await screen.findByRole('navigation', { name: 'Trader navigation' });
    await selectTab(activityTab);
    expect(await screen.findByText(`No ${activityTab.toLowerCase()} recorded in this browser.`)).toBeDefined();

    client.loadProfile.mockResolvedValue(trader);
    act(() => {
      emit(createSignedInState('trader-subject'));
    });
    await screen.findByRole('navigation', { name: 'Trader navigation' });
    await selectTab(activityTab);
    expect(await screen.findByTitle(requestId)).toBeDefined();
  },
);

it.each([
  ['refuses it', createUserRejection(), false],
  ['loses its answer', new Error('Wallet Gateway unavailable'), true],
])(
  'shows the open Account activity whether a deposit counts as sent when the wallet %s after the trader left Pools',
  async (_case, answer, mayHaveReachedCanton) => {
    const { client, reviewDeposit, connection } = depositSetup('cip103');
    const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
    connection.setSnapshot({ snapSession: null, cip103Wallet });
    const approval = Promise.withResolvers<undefined>();
    vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103LiquidityRequest').mockImplementation(
      async (_wallet, _request, _partyId, onBeforeApproval) => {
        onBeforeApproval();
        await approval.promise;
      },
    );
    client.depositRequests.reconcileDeposit.mockImplementation(createStatusReply('pending'));
    await reviewDeposit();
    await clickButton('Sign deposit request');
    await screen.findByRole('button', { name: 'Check status' });
    const requestId = client.depositRequests.prepareDeposit.mock.calls[0]?.[0] ?? '';

    fireEvent.click(screen.getByRole('link', { name: 'Account' }));
    await selectTab('Deposits');
    const details = await openRequestDetails(requestId);
    expect(await details.findByText('Waiting for Canton to record the allocations')).toBeDefined();
    closeRequestDetails();
    await act(async () => {
      approval.reject(answer);
      await approval.promise.catch(() => undefined);
    });
    await waitFor(() => {
      expect(cip103Wallet.release).toHaveBeenCalledOnce();
    });
    expect(screen.queryAllByTitle(requestId)).toHaveLength(mayHaveReachedCanton ? 1 : 0);

    await openBitcoinPool();
    await selectTab('Deposit');
    const poolAction = mayHaveReachedCanton ? 'Check status' : 'Review deposit';
    expect(await screen.findByRole('button', { name: poolAction })).toBeDefined();
  },
);

it('submits a deposit that this browser cannot record for the Account activity', async () => {
  const { client, reviewDeposit } = depositSetup();
  client.depositRequests.submitDeposit.mockImplementation(createStatusReply('confirmed'));
  const saveToSession = sessionStorage.setItem.bind(sessionStorage);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (this === localStorage) throw new DOMException('The storage quota is full.', 'QuotaExceededError');
    saveToSession(key, value);
  });
  await reviewDeposit();
  await clickButton('Sign deposit request');
  await screen.findByText('Deposit settled.');
  expect(client.depositRequests.submitDeposit).toHaveBeenCalledOnce();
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
  expect(screen.queryByRole('navigation', { name: 'Trader navigation', hidden: true })).toBeNull();
  expect(screen.queryByDisplayValue('Private application draft')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  act(() => {
    resolveNext({ ...trader, accountId: 'account-b', displayName: 'Trader B' });
  });
  await screen.findByRole('navigation', { name: 'Trader navigation' });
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
  expect(screen.getByRole('heading', { name: 'Sign in to continue' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  act(() => {
    emit(createSignedInState('trader-subject'));
  });
  await screen.findByRole('navigation', { name: 'Trader navigation' });
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeDefined();
  expect(screen.queryByRole('heading', { name: 'Sign in to continue' })).toBeNull();
});

it('returns to the sign-in panel and drops the account screen on sign-out', async () => {
  const { client, show, emit } = setup(createSignedInState('trader-subject'));
  vi.spyOn(client, 'loadProfile').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
  show();
  await screen.findByRole('navigation', { name: 'Trader navigation' });
  act(() => {
    emit({ status: 'anonymous' });
  });
  expect(screen.queryByRole('navigation', { name: 'Trader navigation', hidden: true })).toBeNull();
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

it('opens the Account activity from a link, on reload and on back, and withdraws a swap without access', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-09T12:00:00.000Z') });
  const { client, show } = traderSetup();
  const party = createParty('CONFIRMED');
  const swap = createSwapRequestForTest('input-A', { partyId: party.partyId, poolId: bitcoinPool.poolId });
  client.onboarding.loadOwnOnboarding.mockResolvedValue({
    ...createOnboardingIn('REJECTED'),
    party,
    verifiedPartyId: party.partyId,
  });
  client.pools.listPools.mockResolvedValue([{ ...bitcoinPool, hasPoolAccess: false }]);
  client.swaps.listOwnSwapRequests
    .mockResolvedValueOnce({ items: [swap], nextCursor: null, reportedAtMs: Date.now() })
    .mockResolvedValue({ items: [{ ...swap, inputReturned: true }], nextCursor: null, reportedAtMs: Date.now() });
  client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    Promise.resolve(createSwapRecoveryForTest(swap, leg)),
  );
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  const connection = createWalletConnectionForTest();
  const cip103Wallet = createCip103WalletForTest();
  connection.setSnapshot({ cip103Wallet });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  const { unmount } = show();
  const navigation = within(await screen.findByRole('navigation', { name: 'Trader navigation' }));
  expect(navigation.getAllByRole('link').map(({ textContent }) => textContent)).toEqual(['Account', 'Faucet', 'Pools']);
  const activity = await screen.findByRole('heading', { level: 2, name: 'Activity' });
  expect(activity).not.toBe(document.activeElement);

  act(() => {
    window.location.hash = '#account-activity';
  });
  await waitFor(() => {
    expect(activity).toBe(document.activeElement);
  });
  expect(navigation.getByRole('link', { name: 'Account' }).getAttribute('aria-current')).toBe('page');
  await openRequestDetails(swap.terms.requestId);
  await clickButton('Withdraw 10 dCBTC');
  await screen.findByText('Returned');
  expect(recover.mock.calls).toEqual([
    [cip103Wallet, createSwapRecoveryForTest(swap, 'input'), swap, 'input', party.partyId, expect.any(Function)],
  ]);
  expect(client.swaps.loadSwapAuthorization).not.toHaveBeenCalled();
  closeRequestDetails();

  fireEvent.click(navigation.getByRole('link', { name: 'Pools' }));
  await screen.findByRole('heading', { level: 1, name: 'Pools' });
  act(() => {
    window.history.back();
  });
  await waitFor(() => {
    expect(screen.getByRole('heading', { level: 2, name: 'Activity' })).toBe(document.activeElement);
  });

  unmount();
  show();
  await waitFor(() => {
    expect(screen.getByRole('heading', { level: 2, name: 'Activity' })).toBe(document.activeElement);
  });
  expect(window.location.hash).toBe('#account-activity');
});

it('shows the swap requests of the delegated pools in the operator workspace', async () => {
  const { client, show } = operatorSetup();
  const swap = createSwapRequestForTest('input-A', { poolId: bitcoinPool.poolId });
  client.swaps.listSwapRequests.mockResolvedValue({ items: [swap], nextCursor: null, pools: [bitcoinPool] });
  show();
  await clickButton('Swaps');

  const table = within(await screen.findByRole('table', { name: 'Swap requests' }));
  expect(screen.getByRole('button', { name: 'Swaps' }).getAttribute('aria-current')).toBe('page');
  expect(table.getByText('10 dCBTC')).toBeDefined();
  expect(table.getByText('Min. 20 cUSDC')).toBeDefined();
  expect(client.swaps.listSwapRequests).toHaveBeenCalledOnce();
});
