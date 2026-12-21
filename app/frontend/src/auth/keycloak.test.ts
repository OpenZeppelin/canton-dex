import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { createKeycloakAuth } from './keycloak';

interface FakeKeycloak {
  authenticated: boolean;
  tokenParsed: { sub?: string; iss?: string } | undefined;
  token: string | undefined;
  onAuthSuccess?: () => void;
  onAuthLogout?: () => void;
  onTokenExpired?: () => void;
  init: Mock<(options: object) => Promise<boolean>>;
  login: Mock<(options: object) => Promise<void>>;
  register: Mock<(options: object) => Promise<void>>;
  logout: Mock<(options: object) => Promise<void>>;
  updateToken: Mock<(minValidity: number) => Promise<boolean>>;
  clearToken: Mock<() => void>;
}

const instances = vi.hoisted(() => [] as FakeKeycloak[]);

vi.mock('keycloak-js', () => ({
  default: class {
    authenticated = false;
    tokenParsed = undefined;
    token = undefined;
    init = vi.fn(() => Promise.resolve(false));
    login = vi.fn(() => Promise.resolve());
    register = vi.fn(() => Promise.resolve());
    logout = vi.fn(() => Promise.resolve());
    updateToken = vi.fn(() => Promise.resolve(true));
    clearToken = vi.fn();
    constructor() {
      instances.push(this);
    }
  },
}));

const config = { url: 'http://keycloak.localhost:8082', realm: 'Dex', clientId: 'dex-web' };
const redirectUri = window.location.origin + window.location.pathname;

function setup() {
  const auth = createKeycloakAuth(config);
  const keycloak = instances.at(-1);
  if (!keycloak) throw new Error('Keycloak was not constructed');
  const changes = vi.fn();
  auth.subscribe(changes);
  return { auth, keycloak, changes };
}

function signIn(keycloak: FakeKeycloak, claims: FakeKeycloak['tokenParsed'] = { sub: 'subject', iss: 'issuer' }) {
  keycloak.authenticated = true;
  keycloak.tokenParsed = claims;
  keycloak.token = 'access-token';
}

beforeEach(() => {
  instances.length = 0;
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

/**
 * The page that Keycloak sends back with the callback in the fragment. Keycloak removes the callback from the URL before
 * its init resolves. Gives the hash when the session shows, and what the tab stored while Keycloak had the page.
 */
async function returnFromKeycloak() {
  window.history.replaceState(null, '', '/#state=state-1&session_state=session-1&code=code-1');
  const { auth, keycloak } = setup();
  keycloak.init.mockImplementationOnce(() => {
    window.history.replaceState(null, '', '/');
    signIn(keycloak);
    return Promise.resolve(true);
  });
  const shown = Promise.withResolvers<string>();
  auth.subscribe(() => {
    shown.resolve(window.location.hash);
  });
  auth.start();
  return { keycloak, storedDuringCheck: Object.values(sessionStorage), hash: await shown.promise };
}

/** A reload at `hash`: the page leaves for Keycloak's session check and comes back. */
async function reloadThroughSessionCheck(hash: string) {
  window.history.replaceState(null, '', '/' + hash);
  const leaving = setup();
  leaving.keycloak.init.mockReturnValueOnce(new Promise(() => {}));
  leaving.auth.start();
  return { leaving, ...(await returnFromKeycloak()) };
}

it('is starting until the session check finishes and checks with PKCE and no login iframe', async () => {
  const { auth, keycloak, changes } = setup();
  expect(auth.getSnapshot()).toEqual({ status: 'starting' });
  expect(keycloak.init).not.toHaveBeenCalled();
  auth.start();
  expect(keycloak.init).toHaveBeenCalledExactlyOnceWith({
    onLoad: 'check-sso',
    pkceMethod: 'S256',
    checkLoginIframe: false,
    redirectUri,
  });
  expect(auth.getSnapshot()).toEqual({ status: 'starting' });
  await vi.waitFor(() => {
    expect(auth.getSnapshot()).toEqual({ status: 'anonymous' });
  });
  expect(changes).toHaveBeenCalledOnce();
});

it.each(['#account-activity', '#pools', '#faucet'])('restores %s after the session check on reload', async (start) => {
  const { leaving, keycloak, storedDuringCheck, hash } = await reloadThroughSessionCheck(start);
  expect(hash).toBe(start);
  expect(storedDuringCheck).toEqual([start]);
  expect(sessionStorage.length).toBe(0);
  expect(leaving.keycloak.init.mock.lastCall?.[0]).toMatchObject({ redirectUri });
  expect(keycloak.init.mock.lastCall?.[0]).toMatchObject({ redirectUri });
  await expect(reloadThroughSessionCheck('').then((reload) => reload.hash)).resolves.toBe('');
});

it.each(['#account', '#unknown', '#pools&code=secret'])('ignores %s on reload', async (start) => {
  const { storedDuringCheck, hash } = await reloadThroughSessionCheck(start);
  expect(hash).toBe('');
  expect(storedDuringCheck).toEqual([]);
});

it('discards an unknown page in session storage', async () => {
  sessionStorage.setItem('restore-page', '#code=secret');
  expect((await returnFromKeycloak()).hash).toBe('');
  expect(sessionStorage.length).toBe(0);
});

it.each([
  ['#account-activity', '#account-activity', ['#account-activity']],
  ['#pools', '', []],
])('returns a sign-in that starts at %s to the fragment %j', async (start, expected, stored) => {
  window.history.replaceState(null, '', '/' + start);
  const { auth, keycloak } = setup();
  await auth.login();
  expect(keycloak.login).toHaveBeenCalledExactlyOnceWith({ redirectUri });
  const returned = await returnFromKeycloak();
  expect(returned.storedDuringCheck).toEqual(stored);
  expect(returned.hash).toBe(expected);
});

it('reports the issuer and subject of an existing session', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot()).toEqual({ status: 'authenticated', issuer: 'issuer', subject: 'subject' });
  });
});

it.each([
  ['no subject', { iss: 'issuer' }],
  ['no issuer', { sub: 'subject' }],
  ['an empty subject', { sub: '', iss: 'issuer' }],
])('fails a session whose token has %s', async (_name, claims) => {
  const { auth, keycloak } = setup();
  signIn(keycloak, claims);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot().status).toBe('failed');
  });
  expect(auth.getSnapshot()).toMatchObject({
    error: { message: 'Your sign-in could not be verified. Please sign in again.' },
  });
});

it('treats an authenticated flag without a parsed token as anonymous', async () => {
  const { auth, keycloak } = setup();
  keycloak.authenticated = true;
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot()).toEqual({ status: 'anonymous' });
  });
});

it('fails with the cause when the sign-in service cannot be reached', async () => {
  const { auth, keycloak } = setup();
  const cause = new Error('network');
  keycloak.init.mockRejectedValueOnce(cause);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot().status).toBe('failed');
  });
  expect(auth.getSnapshot()).toMatchObject({
    error: { message: 'Could not connect to the sign-in service. Please try again.', cause },
  });
});

it('follows sign-in and sign-out events and stops notifying an unsubscribed listener', async () => {
  const auth = createKeycloakAuth(config);
  const keycloak = instances.at(-1) as FakeKeycloak;
  const changes = vi.fn();
  const unsubscribe = auth.subscribe(changes);
  auth.start();
  await vi.waitFor(() => {
    expect(changes).toHaveBeenCalledOnce();
  });
  signIn(keycloak);
  keycloak.onAuthSuccess?.();
  expect(auth.getSnapshot()).toEqual({ status: 'authenticated', issuer: 'issuer', subject: 'subject' });
  keycloak.authenticated = false;
  keycloak.onAuthLogout?.();
  expect(auth.getSnapshot()).toEqual({ status: 'anonymous' });
  expect(changes).toHaveBeenCalledTimes(3);
  unsubscribe();
  keycloak.onAuthLogout?.();
  expect(changes).toHaveBeenCalledTimes(3);
});

it('returns a new state object only when the session changes', async () => {
  const { auth } = setup();
  const before = auth.getSnapshot();
  expect(auth.getSnapshot()).toBe(before);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot()).not.toBe(before);
  });
});

it.each(['login', 'register', 'logout'] as const)('sends %s back to this page', async (action) => {
  const { auth, keycloak } = setup();
  await auth[action]();
  expect(keycloak[action]).toHaveBeenCalledExactlyOnceWith({ redirectUri });
});

it('gives no token while signed out, without refreshing', async () => {
  const { auth, keycloak } = setup();
  await expect(auth.loadAccessToken()).resolves.toBeNull();
  expect(keycloak.updateToken).not.toHaveBeenCalled();
});

it('refreshes a token that is about to expire before returning it', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  keycloak.updateToken.mockImplementationOnce(() => {
    keycloak.token = 'refreshed-token';
    return Promise.resolve(true);
  });
  await expect(auth.loadAccessToken()).resolves.toBe('refreshed-token');
  expect(keycloak.updateToken).toHaveBeenCalledExactlyOnceWith(30);
});

it('gives no token when the session has none', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  keycloak.token = undefined;
  await expect(auth.loadAccessToken()).resolves.toBeNull();
});

it('rejects with the cause when the refresh fails while the session stands', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  const cause = new Error('network');
  keycloak.updateToken.mockRejectedValueOnce(cause);
  await expect(auth.loadAccessToken()).rejects.toBe(cause);
});

it('gives no token when keycloak ends the session on a refused refresh', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  keycloak.updateToken.mockImplementationOnce(() => {
    keycloak.authenticated = false;
    keycloak.token = undefined;
    return Promise.reject(new Error('400'));
  });
  await expect(auth.loadAccessToken()).resolves.toBeNull();
});

it('keeps the session when a background refresh fails and refreshes again once back online', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot().status).toBe('authenticated');
  });
  keycloak.updateToken.mockRejectedValueOnce(new Error('network'));
  keycloak.onTokenExpired?.();
  await Promise.resolve();
  window.dispatchEvent(new Event('online'));
  expect(keycloak.updateToken.mock.calls).toEqual([[30], [30]]);
  await expect(keycloak.updateToken.mock.results[1]?.value).resolves.toBe(true);
  expect(keycloak.clearToken).not.toHaveBeenCalled();
  expect(auth.getSnapshot().status).toBe('authenticated');
});

it('ends the session when keycloak clears the token after the provider refuses the refresh', async () => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  auth.start();
  await vi.waitFor(() => {
    expect(auth.getSnapshot().status).toBe('authenticated');
  });
  keycloak.updateToken.mockImplementationOnce(() => {
    keycloak.authenticated = false;
    keycloak.onAuthLogout?.();
    return Promise.reject(new Error('400'));
  });
  keycloak.onTokenExpired?.();
  expect(auth.getSnapshot()).toEqual({ status: 'anonymous' });
  window.dispatchEvent(new Event('online'));
  expect(keycloak.updateToken).toHaveBeenCalledOnce();
});
