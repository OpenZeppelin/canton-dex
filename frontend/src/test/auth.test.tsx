import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, KeycloakRuntime, type Session } from '../app/runtime';
import { createKeycloakAuth } from '../auth/keycloak';
import type { AuthAdapter, AuthState } from '../auth/types';
import type { DexClient } from '../lib/api/port';
import type { CantonWallet } from '../wallet/types';
import { keycloakSession, operatedBy, testClient } from './clients';
import { goTo } from './flows';
import { pick } from './listbox';
import { testWallet } from './wallets';
import type { GovernanceDecision, GovernancePool, Profile } from '../lib/api/types';

/**
 * keycloak-js, under the tests that run the real adapter. What a test's `init`
 * leaves on the instance is what the provider found.
 */
const provider = vi.hoisted(() => ({
  init: vi.fn<(keycloak: FakeKeycloak, options?: { onLoad?: string }) => Promise<boolean>>(),
}));

interface FakeKeycloak {
  authenticated: boolean;
  tokenParsed: object | undefined;
  clearToken(): void;
}

vi.mock('keycloak-js', () => ({
  default: class {
    authenticated = false;
    tokenParsed: object | undefined;
    onAuthLogout?: () => void;
    init(options?: { onLoad?: string }) {
      return provider.init(this, options);
    }
    /** As keycloak-js does when a token can no longer be refreshed. */
    clearToken() {
      this.authenticated = false;
      this.tokenParsed = undefined;
      this.onAuthLogout?.();
    }
  },
}));

const DAVID: Profile = {
  accountId: 'b2e4f6a8-0000-4000-8000-000000000002',
  displayName: 'David Whitfield',
  role: 'TRADER',
  partyId: null,
};

type Stub = AuthAdapter & {
  login: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
};

function stubAuth(state: AuthState): Stub {
  return {
    start: async (onChange) => onChange(state),
    login: vi.fn(async () => {}),
    register: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    accessToken: async () => 'stub-token',
  };
}

/** A venue that answers every read, so only the session behaviour is under test. */
type ClientParts = Parameters<typeof testClient>[0];

function stubClient(overrides: ClientParts = {}): DexClient {
  return testClient({
    me: () => Promise.resolve(DAVID),
    ...overrides,
    onboarding: { mine: () => Promise.resolve(null), ...overrides.onboarding },
    pools: { list: () => Promise.resolve([]), ...overrides.pools },
    admin: { listOnboardings: () => Promise.resolve([]), ...overrides.admin },
  });
}

/** A wallet nothing in these tests reaches for; the session is what is under test. */
const IDLE_WALLET: CantonWallet = testWallet();

function authenticated(subject: string): AuthState {
  return {
    status: 'authenticated',
    principal: {
      issuer: 'http://localhost:18082/realms/Dex',
      subject,
      username: subject,
    },
    error: null,
  };
}

function renderWithAuth(auth: AuthAdapter, client: DexClient = stubClient()) {
  render(
    <KeycloakRuntime auth={auth} client={client} wallet={IDLE_WALLET}>
      <App />
    </KeycloakRuntime>,
  );
  return userEvent.setup();
}

afterEach(() => vi.useRealTimers());

async function openAccount() {
  await screen.findByRole('navigation', { name: 'Sections' });
  if (!screen.queryByRole('dialog', { name: 'Account and settings' })) {
    await userEvent.click(await screen.findByRole('button', { name: 'Account and settings' }));
  }
}

describe('real sign-in', () => {
  it('asks an anonymous visitor to sign in and offers no simulated identities', async () => {
    const auth = stubAuth({
      status: 'anonymous',
      principal: null,
      error: null,
    });
    const user = renderWithAuth(auth);

    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    expect(screen.queryByLabelText('Demo identity')).not.toBeInTheDocument();

    vi.mocked(auth.login).mockRejectedValueOnce(new Error('Sign-in unavailable'));
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(auth.login).toHaveBeenCalledOnce();
    expect(await screen.findByText('Sign-in unavailable')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(auth.login).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText('Sign-in unavailable')).not.toBeInTheDocument());
  });

  it('sends a new visitor to the provider to create their own account', async () => {
    const auth = stubAuth({
      status: 'anonymous',
      principal: null,
      error: null,
    });
    const user = renderWithAuth(auth);

    vi.mocked(auth.register).mockRejectedValueOnce(new Error('Registration unavailable'));
    await user.click(await screen.findByRole('button', { name: 'Create an account' }));

    expect(auth.register).toHaveBeenCalledOnce();
    expect(await screen.findByText('Registration unavailable')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Create an account' }));
    expect(auth.register).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText('Registration unavailable')).not.toBeInTheDocument());
    // The webapp collects no password of its own.
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
  });

  it('does not claim a session it does not have', async () => {
    renderWithAuth(stubAuth({ status: 'anonymous', principal: null, error: null }));

    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Workspace navigation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
  });

  it('stops background notifications when authentication ends even if the last profile remains', async () => {
    vi.useFakeTimers();
    const mine = vi.fn(() => Promise.resolve(null));
    const client = stubClient({ onboarding: { mine } });
    const session = keycloakSession(DAVID);
    const show = (current: Session) => (
      <DexProvider client={client} session={current}>
        <App />
      </DexProvider>
    );
    const view = render(show(session));
    await act(async () => {});

    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    expect(mine).toHaveBeenCalled();

    view.rerender(
      show({
        ...session,
        auth: { status: 'anonymous', principal: null, error: null },
      }),
    );
    const reads = mine.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(20_000));

    expect(screen.getByText('Sign in to continue')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Notifications/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Updates' })).not.toBeInTheDocument();
    expect(mine.mock.calls.length).toBe(reads);
  });

  it('reports a failed sign-in instead of falling back to the demo', async () => {
    renderWithAuth(
      stubAuth({
        status: 'failed',
        principal: null,
        error: new Error('Could not reach the identity provider at http://localhost:18082.'),
      }),
    );

    expect(await screen.findByText('Cannot reach the identity provider')).toBeInTheDocument();
    // What the reader can do about it, rather than how the app is built.
    expect(screen.getByText(/Could not reach the identity provider at/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Demo identity')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Onboarding' })).not.toBeInTheDocument();
  });

  it('takes the caller and their role from the venue, not from the token', async () => {
    const me = vi.fn(() => Promise.resolve(DAVID));
    renderWithAuth(
      stubAuth({
        status: 'authenticated',
        principal: {
          issuer: 'http://localhost:18082/realms/Dex',
          subject: 'c0ffee00-dead-beef-0000-000000000000',
          username: 'david',
        },
        error: null,
      }),
      stubClient({ me }),
    );

    // A subject the venue has never seen still gets a profile, because the
    // backend provisions one. Nothing here maps a principal to a fixture.
    await openAccount();
    expect(await screen.findByText('David Whitfield')).toBeInTheDocument();
    expect(screen.getByText('Trader')).toBeInTheDocument();
    expect(me).toHaveBeenCalled();
    expect(screen.queryByLabelText('Demo identity')).not.toBeInTheDocument();
  });

  it('shows a trader only the sections the venue can serve', async () => {
    const user = renderWithAuth(stubAuth(authenticated('david')));

    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    const sections = Array.from(nav.querySelectorAll('button')).map((button) => button.textContent);
    expect(sections).toEqual(['Trade', 'Pools', 'Positions', 'Faucet']);
    const secondary = screen.getByRole('navigation', { name: 'Account' });
    const accountButtons = () =>
      within(secondary)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent);
    const expand = within(secondary).getByRole('button', {
      name: 'Expand Account overview',
    });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(accountButtons()).toEqual(['Account overview', 'Expand Account overview']);

    await user.click(expand);

    expect(
      within(secondary).getByRole('button', {
        name: 'Collapse Account overview',
      }),
    ).toHaveAttribute('aria-expanded', 'true');
    expect(accountButtons()).toEqual([
      'Account overview',
      'Collapse Account overview',
      'Onboarding',
      'Canton key index',
    ]);
  });

  it('shows an operator and the DVV the sections the venue serves, and no trader screen', async () => {
    // The operator's sections follow the governance read, which lands after the first render.
    const buttonsOf = (name: string) =>
      Array.from(screen.getByRole('navigation', { name }).querySelectorAll('button')).map(
        (button) => button.textContent,
      );
    renderWithAuth(
      stubAuth(authenticated('david')),
      stubClient({
        me: () =>
          Promise.resolve({
            ...DAVID,
            role: 'OPERATOR',
            partyId: 'operator-a::1220a',
          }),
        admin: {
          listOnboardings: () => Promise.resolve([]),
          listPoolProposals: () => Promise.resolve([]),
          listPools: () => Promise.resolve([]),
        },
        governance: { status: operatedBy('operator-a::1220a') },
      }),
    );
    await waitFor(() =>
      expect(buttonsOf('Sections')).toEqual(['Onboarding requests', 'Pools', 'Pool access', 'Settlement']),
    );
    expect(screen.queryByRole('navigation', { name: 'Governance' })).not.toBeInTheDocument();
    cleanup();

    // The DVV manages each pool independently and holds no operator screen.
    // One pool rejected its offer while another still waits for its successor.
    const operatorA = 'operator-a::1220a';
    const operatorB = 'operator-b::1220b';
    const offer = {
      proposalId: 'op-0003',
      previousOperator: operatorA,
      successor: operatorB,
    };
    const pool = (
      poolId: string,
      name: string,
      proposal: GovernancePool['proposal'],
      lastDecision: GovernanceDecision,
    ): GovernancePool => ({
      poolId,
      name,
      currentOperator: operatorA,
      operatorReady: true,
      paused: true,
      operatorChangePending: false,
      proposal,
      delegated: false,
      lastDecision,
    });
    const rejected = pool('00pool0001', 'BTC / USDC', null, {
      ...offer,
      proposalId: 'op-0002',
      action: 'reject',
      actor: operatorB,
      decidedAt: '2026-10-05T10:00:00.000001Z',
    });
    const earlier: GovernanceDecision = {
      proposalId: 'op-0001',
      previousOperator: operatorB,
      successor: operatorA,
      action: 'accept',
      actor: operatorA,
      decidedAt: '2026-10-01T09:00:00Z',
    };
    let withdrawn = false;
    const decide = vi.fn(async () => {
      withdrawn = true;
    });
    const propose = vi.fn(() => Promise.resolve());
    const user = renderWithAuth(
      stubAuth(authenticated('dvv')),
      stubClient({
        me: () =>
          Promise.resolve({
            ...DAVID,
            displayName: 'Venue authority',
            role: 'DVV',
            partyId: 'dvv::1220',
          }),
        governance: {
          listPoolProposals: () => Promise.resolve([]),
          status: () =>
            Promise.resolve({
              activeOperator: operatorA,
              operating: false,
              candidates: [],
              traders: [],
              pools: [
                rejected,
                withdrawn
                  ? pool('00pool0002', 'USDC / EURC', null, {
                      ...offer,
                      action: 'withdraw',
                      actor: 'dvv::1220',
                      decidedAt: '2026-10-05T11:00:00Z',
                    })
                  : pool('00pool0002', 'USDC / EURC', offer, earlier),
              ],
            }),
          decide,
          propose,
        },
      }),
    );
    await waitFor(() => expect(buttonsOf('Sections')).toEqual(['New pool proposals', 'Active pools']));
    expect(screen.queryByRole('button', { name: 'Trade' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Onboarding requests' })).not.toBeInTheDocument();

    // A rejected pool leaves the others as they are, and a waiting pool keeps its previous result.
    await user.click(screen.getByRole('button', { name: 'Active pools' }));
    const rejectedRow = within(await screen.findByRole('row', { name: /BTC \/ USDC/ }));
    expect(rejectedRow.getByText('Rejected')).toBeInTheDocument();
    expect(rejectedRow.queryByText('Pending')).not.toBeInTheDocument();
    const waitingRow = within(screen.getByRole('row', { name: /USDC \/ EURC/ }));
    expect(waitingRow.getByText('Pending')).toBeInTheDocument();
    expect(waitingRow.getByText('Accepted')).toBeInTheDocument();
    expect(waitingRow.queryByText('Rejected')).not.toBeInTheDocument();

    // The filter reads each pool's state now: a waiting pool is Pending, whatever its previous result.
    await pick(user, 'Succession status', 'Accepted');
    expect(await screen.findByText('No pool matches')).toBeInTheDocument();
    await pick(user, 'Succession status', 'Pending');
    const pendingRow = within(await screen.findByRole('row', { name: /USDC \/ EURC/ }));
    expect(pendingRow.getByText('Accepted')).toBeInTheDocument();
    expect(screen.queryByRole('row', { name: /BTC \/ USDC/ })).not.toBeInTheDocument();
    await pick(user, 'Succession status', 'Rejected');
    expect(await screen.findByRole('row', { name: /BTC \/ USDC/ })).toBeInTheDocument();
    expect(screen.queryByRole('row', { name: /USDC \/ EURC/ })).not.toBeInTheDocument();
    await pick(user, 'Succession status', 'No succession');
    await user.click(await screen.findByRole('button', { name: 'Show all pools' }));
    expect(screen.getByRole('row', { name: /BTC \/ USDC/ })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /USDC \/ EURC/ })).toBeInTheDocument();

    // Withdrawing one pool leaves the other pool's rejected result intact.
    await user.click(
      within(screen.getByRole('row', { name: /USDC \/ EURC/ })).getByRole('button', { name: /^Withdraw proposal/ }),
    );
    expect(decide).toHaveBeenCalledWith('00pool0002', 'withdraw');
    const withdrawnRow = within(await screen.findByRole('row', { name: /USDC \/ EURC/ }));
    await user.click(await withdrawnRow.findByRole('button', { name: /^Propose successor/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Propose successor' }));
    const successor = dialog.getByRole('textbox', { name: 'Successor party' });
    expect(successor).toHaveValue('');
    expect(screen.queryByRole('button', { name: /^Withdraw proposal/ })).not.toBeInTheDocument();
    const proposeButton = dialog.getByRole('button', {
      name: 'Propose successor',
    });
    expect(proposeButton).toBeDisabled();
    await user.type(successor, '   ');
    expect(proposeButton).toBeDisabled();
    // The DVV can enter any party even when the venue has no configured candidates.
    await user.type(successor, 'new-operator::1220generic  ');
    await user.click(proposeButton);
    await waitFor(() => expect(propose).toHaveBeenCalledWith('00pool0002', 'new-operator::1220generic'));
  });

  it('reports a profile the client cannot load, instead of waiting forever', async () => {
    const me = vi.fn<DexClient['me']>().mockRejectedValue(new Error('The venue is unreachable'));
    const user = renderWithAuth(stubAuth(authenticated('david')), stubClient({ me }));

    expect(await screen.findByText('Could not load your account')).toBeInTheDocument();
    expect(screen.getByText('The venue is unreachable')).toBeInTheDocument();

    me.mockResolvedValue(DAVID);
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await goTo(user, 'Onboarding');
    const legalName = await screen.findByLabelText('Legal name');
    await user.type(legalName, 'Acme Trading Ltd');
    await user.type(screen.getByLabelText('Country of incorporation'), 'PT');
    await user.click(screen.getByRole('checkbox', { name: /passport\.pdf/ }));

    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      visibility.mockReturnValue('hidden');
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      me.mockRejectedValueOnce(new Error('Account refresh unavailable'));
      visibility.mockReturnValue('visible');
      act(() => document.dispatchEvent(new Event('visibilitychange')));

      const retry = await screen.findByRole('button', {
        name: 'Retry account refresh',
      });
      expect(screen.getByText('Account refresh unavailable')).toBeInTheDocument();
      expect(screen.queryByText('Could not load your account')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Legal name')).toBe(legalName);
      expect(legalName).toHaveValue('Acme Trading Ltd');

      let complete: ((profile: Profile) => void) | undefined;
      me.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      await user.click(retry);
      await waitFor(() => expect(complete).toBeDefined());
      expect(screen.getByLabelText('Legal name')).toBe(legalName);
      expect(legalName).toHaveValue('Acme Trading Ltd');

      await act(async () => complete!(DAVID));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Retry account refresh' })).not.toBeInTheDocument(),
      );
      expect(screen.getByLabelText('Legal name')).toBe(legalName);
      expect(legalName).toHaveValue('Acme Trading Ltd');
      expect(screen.getByLabelText('Country of incorporation')).toHaveValue('PT');
      expect(screen.getByRole('checkbox', { name: /passport\.pdf/ })).toBeChecked();
    } finally {
      visibility.mockRestore();
    }
  });

  it('drops the previous caller the moment a different principal signs in', async () => {
    let publish: ((state: AuthState) => void) | undefined;
    const auth: AuthAdapter = {
      start: async (onChange) => {
        publish = onChange;
        onChange(authenticated('alice'));
      },
      login: async () => {},
      register: async () => {},
      logout: async () => {},
      accessToken: async () => 'stub-token',
    };
    let held: (() => void) | undefined;
    const profiles: Record<string, Profile> = {
      alice: { ...DAVID, accountId: 'alice', displayName: 'Alice Carter' },
      bob: { ...DAVID, accountId: 'bob', displayName: 'Bob Sullivan' },
    };
    let who = 'alice';
    render(
      <KeycloakRuntime
        auth={auth}
        client={stubClient({
          me: async () => {
            const answer = profiles[who]!;
            // The second caller's answer is slow, so the gap is observable.
            if (who === 'bob') await new Promise<void>((resolve) => (held = resolve));
            return answer;
          },
        })}
        wallet={IDLE_WALLET}
      >
        <App />
      </KeycloakRuntime>,
    );

    await openAccount();
    expect(await screen.findByText('Alice Carter')).toBeInTheDocument();

    who = 'bob';
    await act(async () => publish!(authenticated('bob')));

    // Alice is gone before Bob's profile lands, not after.
    expect(screen.queryByText('Alice Carter')).not.toBeInTheDocument();
    await act(async () => held!());
    await openAccount();
    expect(await screen.findByText('Bob Sullivan')).toBeInTheDocument();
  });

  it('keeps nothing of the caller once they are no longer signed in', async () => {
    let publish: ((state: AuthState) => void) | undefined;
    const auth: AuthAdapter = {
      start: async (onChange) => {
        publish = onChange;
        onChange(authenticated('alice'));
      },
      login: async () => {},
      register: async () => {},
      logout: async () => {},
      accessToken: async () => 'stub-token',
    };
    render(
      <KeycloakRuntime auth={auth} client={stubClient()} wallet={IDLE_WALLET}>
        <App />
      </KeycloakRuntime>,
    );

    await openAccount();
    expect(await screen.findByText('David Whitfield')).toBeInTheDocument();

    await act(async () => publish!({ status: 'anonymous', principal: null, error: null }));

    expect(screen.queryByText('David Whitfield')).not.toBeInTheDocument();
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
  });

  it('signs out through the adapter', async () => {
    const auth = stubAuth(authenticated('david'));
    const user = renderWithAuth(auth);

    vi.mocked(auth.logout).mockRejectedValueOnce(new Error('Sign-out unavailable'));
    await openAccount();
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(auth.logout).toHaveBeenCalledOnce();
    expect(await screen.findByText('Sign-out unavailable')).toBeInTheDocument();
    expect(screen.getByText('David Whitfield')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(auth.logout).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText('Sign-out unavailable')).not.toBeInTheDocument());
  });
});

describe('the Keycloak adapter, when the runtime mounts again', () => {
  const CONFIG = {
    url: 'http://localhost:18082',
    realm: 'Dex',
    clientId: 'dex-web',
  };

  /** An init that finds a session, as check-sso does for a caller already signed in. */
  async function findsDavid(keycloak: FakeKeycloak) {
    keycloak.authenticated = true;
    keycloak.tokenParsed = { sub: 'david', preferred_username: 'david' };
    return true;
  }

  /** The runtime as main.tsx mounts it. HMR unmounts it and mounts it again. */
  function mount(auth: AuthAdapter) {
    return render(
      <StrictMode>
        <KeycloakRuntime auth={auth} client={stubClient()} wallet={IDLE_WALLET}>
          <App />
        </KeycloakRuntime>
      </StrictMode>,
    );
  }

  it.each([
    ['a session', findsDavid, 'David Whitfield'],
    ['no session', async () => false, 'Sign in to continue'],
    ['a failed start', () => Promise.reject(new Error('Network down')), 'Cannot reach the identity provider'],
  ])('tells it of %s, without asking the provider twice', async (_, init, shown) => {
    provider.init.mockImplementation(init);
    const auth = createKeycloakAuth(CONFIG);

    const first = mount(auth);
    if (shown === 'David Whitfield') await openAccount();
    expect(await screen.findByText(shown)).toBeInTheDocument();
    first.unmount();

    mount(auth);
    if (shown === 'David Whitfield') await openAccount();
    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(provider.init).toHaveBeenCalledOnce();
  });

  it('checks for a signed-in session by default, and skips the check when told to', async () => {
    provider.init.mockImplementation(async () => false);

    const trading = mount(createKeycloakAuth(CONFIG));
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    trading.unmount();
    mount(createKeycloakAuth(CONFIG, { checkSso: false }));
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();

    expect(provider.init.mock.calls.map(([, options]) => options?.onLoad)).toEqual(['check-sso', undefined]);
  });

  it('answers the runtime mounted while the first start still runs', async () => {
    let finish: (() => void) | undefined;
    provider.init.mockImplementation(
      (keycloak) => new Promise((resolve) => (finish = () => resolve(findsDavid(keycloak)))),
    );
    const auth = createKeycloakAuth(CONFIG);

    mount(auth).unmount();
    mount(auth);
    expect(screen.getByText('Starting…')).toBeInTheDocument();

    await act(async () => finish!());
    await openAccount();
    expect(await screen.findByText('David Whitfield')).toBeInTheDocument();
    expect(provider.init).toHaveBeenCalledOnce();
  });

  it('does not bring back a session the provider has since ended', async () => {
    let keycloak: FakeKeycloak | undefined;
    provider.init.mockImplementation((instance) => {
      keycloak = instance;
      return findsDavid(instance);
    });
    const auth = createKeycloakAuth(CONFIG);

    const first = mount(auth);
    await openAccount();
    expect(await screen.findByText('David Whitfield')).toBeInTheDocument();
    await act(async () => keycloak!.clearToken());
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    first.unmount();

    mount(auth);
    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    expect(screen.queryByText('David Whitfield')).not.toBeInTheDocument();
  });
});

describe('a token the venue cannot tell apart', () => {
  it('is refused rather than collapsing two callers onto one session', async () => {
    renderWithAuth(
      stubAuth({
        status: 'authenticated',
        // A state with no principal cannot key one caller apart from another.
        principal: null,
        error: null,
      }),
    );

    expect(await screen.findByText('Sign in to continue')).toBeInTheDocument();
    expect(screen.queryByText('David Whitfield')).not.toBeInTheDocument();
  });
});
