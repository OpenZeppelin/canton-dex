import { createDexClient, type Profile } from '@canton-dex/client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { onboardingIn } from './test/onboarding';

const approvedOnboarding = onboardingIn('AWAITING_PARTY');
const snap = { id: 'npm:@chainsafe/canton-snap', version: '1.0.1', blocked: false, enabled: true };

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
  const client = createDexClient({ baseUrl: '/api', getAccessToken: auth.accessToken });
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
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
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
  const provider = {
    isMetaMask: true,
    request: vi.fn(({ method }: { method: string }) =>
      Promise.resolve(method === 'wallet_getSnaps' ? { 'npm:@chainsafe/canton-snap': snap } : {}),
    ),
    on: vi.fn(),
    removeListener: vi.fn(() => {
      if (!order.includes('wallet')) order.push('wallet');
    }),
  };
  const announce = () => {
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', { detail: { info: { rdns: 'io.metamask.flask' }, provider } }),
    );
  };
  window.addEventListener('eip6963:requestProvider', announce);
  try {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Create a new party' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Connect MetaMask + Canton Snap' }));
    await screen.findByRole('button', { name: 'Disconnect MetaMask' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => {
      expect(auth.logout).toHaveBeenCalledOnce();
    });
    expect(order).toEqual(['wallet', 'logout']);
  } finally {
    window.removeEventListener('eip6963:requestProvider', announce);
  }
});

it('keeps the connected trader wallet in the navbar on every trader screen', async () => {
  const { client, show } = setup(signedIn('navbar-trader'));
  vi.spyOn(client, 'me').mockResolvedValue(trader);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  vi.spyOn(client.faucet, 'instruments').mockResolvedValue([]);
  const provider = {
    request: vi.fn(() => Promise.resolve({ 'npm:@chainsafe/canton-snap': snap })),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  const announce = () => {
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', { detail: { info: { rdns: 'io.metamask.flask' }, provider } }),
    );
  };
  window.addEventListener('eip6963:requestProvider', announce);
  try {
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect wallet' }));
    fireEvent.click(screen.getByRole('button', { name: 'MetaMask + Canton Snap' }));
    for (const page of ['Faucet', 'Account']) {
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
    }
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect wallet' }));
    expect(screen.getByRole('button', { name: 'Connect wallet' })).toBeDefined();
  } finally {
    window.removeEventListener('eip6963:requestProvider', announce);
    window.history.replaceState(null, '', '/');
  }
});
