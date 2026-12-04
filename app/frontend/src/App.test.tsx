import type { Profile } from '@canton-dex/client';
import { createPartySetupWizard, createWalletConnection } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { createPoolForTest } from './test/client';
import { clickButton, clientForTest, createOnboardingIn, createParty, signer } from './test/onboarding';
import { createPartySetupWizardForTest, createSnapWalletForTest, createWalletConnectionForTest } from './test/wallets';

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
  expect(screen.queryByRole('link', { name: 'Pools' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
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

it('opens an editable deposit form for each pool, including pools without a grant', async () => {
  const { client, show } = setup(createSignedInState('trader-subject'));
  client.loadProfile.mockResolvedValue(trader);
  client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
  client.pools.listPools.mockResolvedValue([
    createPoolForTest('btc-pool', 'dCBTC'),
    { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false },
  ]);
  show();
  fireEvent.change(await screen.findByRole('textbox', { name: 'Legal name' }), {
    target: { value: 'Trader draft' },
  });
  fireEvent.click(screen.getByRole('link', { name: 'Pools' }));

  const bitcoinCard = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  const goldCard = within(screen.getByRole('group', { name: 'deXAU/cUSDC' }));
  expect(bitcoinCard.getByText('Access approved')).toBeDefined();
  expect(goldCard.getByText('Access required')).toBeDefined();

  fireEvent.click(bitcoinCard.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'dCBTC/cUSDC' })).toBe(document.activeElement);
  const bitcoinDeposit = screen.getByRole('form', { name: 'Provide liquidity' });
  const bitcoinAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Base amount (dCBTC)' });
  const bitcoinQuoteAmount = within(bitcoinDeposit).getByRole<HTMLInputElement>('textbox', {
    name: 'Quote amount (cUSDC)',
  });
  fireEvent.change(bitcoinAmount, { target: { value: '0.25' } });
  fireEvent.change(bitcoinQuoteAmount, { target: { value: '100.5' } });
  expect(bitcoinAmount.value).toBe('0.25');
  expect(bitcoinQuoteAmount.value).toBe('100.5');
  expect(within(bitcoinDeposit).getByRole<HTMLButtonElement>('button', { name: 'Deposit' }).disabled).toBe(true);
  expect(fireEvent.submit(bitcoinDeposit)).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'deXAU/cUSDC' })).toBe(document.activeElement);
  const goldDeposit = screen.getByRole('form', { name: 'Provide liquidity' });
  const goldAmount = within(goldDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Base amount (deXAU)' });
  const goldQuoteAmount = within(goldDeposit).getByRole<HTMLInputElement>('textbox', { name: 'Quote amount (cUSDC)' });
  fireEvent.change(goldAmount, { target: { value: '1.5' } });
  expect(goldAmount.value).toBe('1.5');
  expect(goldQuoteAmount.value).toBe('');
  expect(within(goldDeposit).getByRole<HTMLButtonElement>('button', { name: 'Deposit' }).disabled).toBe(true);

  fireEvent.click(screen.getByRole('link', { name: 'Account' }));
  expect((await screen.findByRole<HTMLInputElement>('textbox', { name: 'Legal name' })).value).toBe('Trader draft');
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
  const { client, show } = setup(createSignedInState('trader-subject'));
  const pool = createPoolForTest('btc-pool', 'dCBTC');
  client.loadProfile.mockResolvedValue(trader);
  client.onboarding.loadOwnOnboarding.mockResolvedValue(null);
  client.pools.listPools
    .mockResolvedValueOnce([pool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...pool, hasPoolAccess: false }]);
  show();
  fireEvent.click(await screen.findByRole('link', { name: 'Pools' }));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const baseAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Base amount (dCBTC)' });
  fireEvent.change(baseAmount, { target: { value: '1.25' } });
  expect(screen.getByText('Access approved')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(screen.queryByText('Access approved')).toBeNull();
  expect(screen.getByText('Access unavailable')).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Access required');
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
