import Keycloak, { type KeycloakServerConfig } from 'keycloak-js';
import type { AuthAdapter, AuthState } from './types';

function failed(message: string, cause?: unknown): AuthState {
  return { status: 'failed', principal: null, error: new Error(message, { cause }) };
}

export function createKeycloakAuth(config: KeycloakServerConfig): AuthAdapter {
  const keycloak = new Keycloak(config);
  const redirectUri = window.location.origin + window.location.pathname;
  let subscriber: (state: AuthState) => void = () => {};
  // keycloak-js refuses a second init, and StrictMode mounts effects twice.
  let started: Promise<void> | null = null;
  // A remounted subscriber receives the latest auth state.
  let current: AuthState | null = null;

  function publish(state: AuthState) {
    current = state;
    subscriber(state);
  }

  function snapshot(): AuthState {
    const claims = keycloak.tokenParsed;
    if (!keycloak.authenticated || !claims) return { status: 'anonymous', principal: null, error: null };
    if (!claims.sub || !claims.iss) return failed('Your sign-in could not be verified. Please sign in again.');
    const username = typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined;
    return { status: 'authenticated', principal: { issuer: claims.iss, subject: claims.sub, username }, error: null };
  }

  return {
    async start(onChange) {
      subscriber = onChange;
      if (current) onChange(current);
      if (started) return started;
      keycloak.onAuthSuccess = () => { publish(snapshot()); };
      keycloak.onAuthLogout = () => { publish(snapshot()); };
      keycloak.onTokenExpired = () => {
        void keycloak.updateToken(30).catch(() => { keycloak.clearToken(); });
      };
      started = keycloak.init({
        onLoad: 'check-sso',
        pkceMethod: 'S256',
        // The app has no silent-check page.
        checkLoginIframe: false,
        redirectUri,
      }).then(
        () => { publish(snapshot()); },
        (cause: unknown) => { publish(failed('Could not connect to the sign-in service. Please try again.', cause)); },
      );
      return started;
    },
    login: () => keycloak.login({ redirectUri }),
    register: () => keycloak.register({ redirectUri }),
    logout: () => keycloak.logout({ redirectUri }),
    async accessToken() {
      if (!keycloak.authenticated) return null;
      return keycloak.updateToken(30).then(() => keycloak.token ?? null, () => null);
    },
  };
}
