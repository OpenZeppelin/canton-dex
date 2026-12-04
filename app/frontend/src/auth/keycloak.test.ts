import { beforeEach, expect, it, vi, type Mock } from 'vitest';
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

it.each([
  ['the refresh fails', (keycloak: FakeKeycloak) => keycloak.updateToken.mockRejectedValueOnce(new Error('expired'))],
  ['the session has no token', (keycloak: FakeKeycloak) => (keycloak.token = undefined)],
])('gives no token when %s', async (_name, arrange) => {
  const { auth, keycloak } = setup();
  signIn(keycloak);
  arrange(keycloak);
  await expect(auth.loadAccessToken()).resolves.toBeNull();
});

it('refreshes an expired token in the background and clears it when that fails', async () => {
  const { auth, keycloak } = setup();
  auth.start();
  keycloak.onTokenExpired?.();
  expect(keycloak.updateToken).toHaveBeenCalledExactlyOnceWith(30);
  await Promise.resolve();
  expect(keycloak.clearToken).not.toHaveBeenCalled();
  keycloak.updateToken.mockRejectedValueOnce(new Error('refresh token expired'));
  keycloak.onTokenExpired?.();
  await vi.waitFor(() => {
    expect(keycloak.clearToken).toHaveBeenCalledOnce();
  });
});
