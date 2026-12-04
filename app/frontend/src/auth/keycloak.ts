import Keycloak, { type KeycloakServerConfig } from 'keycloak-js';

/** Who the identity provider says is signed in. Roles never come from here. */
export type AuthState =
  | { status: 'starting' | 'anonymous' }
  | { status: 'authenticated'; issuer: string; subject: string; username?: string }
  | { status: 'failed'; error: Error };

export interface AuthAdapter {
  /** Checks for an existing session. Call once, before rendering. */
  start: () => void;
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => AuthState;
  login: () => Promise<void>;
  /** Sends the visitor to the provider's own sign-up page. */
  register: () => Promise<void>;
  logout: () => Promise<void>;
  /** Only the API client calls this, before each request. Nothing stores its result. */
  loadAccessToken: () => Promise<string | null>;
}

/** A token that expires sooner than this is refreshed before it is used. */
const MIN_TOKEN_VALIDITY_SECONDS = 30;

export function createKeycloakAuth(config: KeycloakServerConfig): AuthAdapter {
  const keycloak = new Keycloak(config);
  const redirectUri = window.location.origin + window.location.pathname;
  const listeners = new Set<() => void>();
  let state: AuthState = { status: 'starting' };

  function publish(next: AuthState) {
    state = next;
    for (const listener of listeners) listener();
  }

  function publishSession() {
    const claims = keycloak.tokenParsed;
    if (!keycloak.authenticated || !claims) publish({ status: 'anonymous' });
    else if (!claims.sub || !claims.iss)
      publish({ status: 'failed', error: new Error('Your sign-in could not be verified. Please sign in again.') });
    else
      publish({
        status: 'authenticated',
        issuer: claims.iss,
        subject: claims.sub,
        ...(typeof claims.preferred_username === 'string' && { username: claims.preferred_username }),
      });
  }

  return {
    start() {
      keycloak.onAuthSuccess = publishSession;
      keycloak.onAuthLogout = publishSession;
      keycloak.onTokenExpired = () => {
        void keycloak.updateToken(MIN_TOKEN_VALIDITY_SECONDS).catch(() => {
          keycloak.clearToken();
        });
      };
      // The app has no silent-check page, so the login iframe is off.
      keycloak
        .init({ onLoad: 'check-sso', pkceMethod: 'S256', checkLoginIframe: false, redirectUri })
        .then(publishSession, (cause: unknown) => {
          publish({
            status: 'failed',
            error: new Error('Could not connect to the sign-in service. Please try again.', { cause }),
          });
        });
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => state,
    login: () => keycloak.login({ redirectUri }),
    register: () => keycloak.register({ redirectUri }),
    logout: () => keycloak.logout({ redirectUri }),
    async loadAccessToken() {
      if (!keycloak.authenticated) return null;
      return keycloak.updateToken(MIN_TOKEN_VALIDITY_SECONDS).then(
        () => keycloak.token ?? null,
        () => null,
      );
    },
  };
}
