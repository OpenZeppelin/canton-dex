import Keycloak, { type KeycloakServerConfig } from 'keycloak-js';
import { accountActivityHash } from '../app/helpers';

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
  /**
   * Only the API client calls this, before each request. Nothing stores its result. Gives `null` while signed out,
   * also when the refresh finds that the session ended, and rejects with the cause when a refresh fails while the
   * session stands.
   */
  loadAccessToken: () => Promise<string | null>;
}

/** A token that expires sooner than this is refreshed before it is used. */
const MIN_TOKEN_VALIDITY_SECONDS = 30;

/**
 * The session check leaves the page and returns to the bare redirect URI, so a reload of the Account activity loses its
 * fragment. Only this flag crosses the round trip: never a fragment, a code or a token.
 */
const RESTORE_ACTIVITY_KEY = 'restore-account-activity';

function rememberAccountActivity() {
  try {
    if (window.location.hash === accountActivityHash) sessionStorage.setItem(RESTORE_ACTIVITY_KEY, 'true');
  } catch {
    // Blocked storage only opens Account without its activity.
  }
}

/** Opens the Account activity again once Keycloak has removed its callback parameters from the URL. */
function restoreAccountActivity() {
  try {
    if (sessionStorage.getItem(RESTORE_ACTIVITY_KEY) === null) return;
    sessionStorage.removeItem(RESTORE_ACTIVITY_KEY);
    if (window.location.hash === '') window.history.replaceState(window.history.state, '', accountActivityHash);
  } catch {
    // Blocked storage only opens Account without its activity.
  }
}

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

  /**
   * A failed refresh keeps the session, so a network drop does not sign the trader out mid-signing. keycloak-js clears
   * the token itself when the provider answers that the session ended. Otherwise the next request or the browser coming
   * back online refreshes again.
   */
  function refreshInBackground() {
    if (keycloak.authenticated) void keycloak.updateToken(MIN_TOKEN_VALIDITY_SECONDS).catch(() => undefined);
  }

  return {
    start() {
      keycloak.onAuthSuccess = publishSession;
      keycloak.onAuthLogout = publishSession;
      keycloak.onTokenExpired = refreshInBackground;
      window.addEventListener('online', refreshInBackground);
      rememberAccountActivity();
      // The app has no silent-check page, so the login iframe is off.
      keycloak.init({ onLoad: 'check-sso', pkceMethod: 'S256', checkLoginIframe: false, redirectUri }).then(
        () => {
          restoreAccountActivity();
          publishSession();
        },
        (cause: unknown) => {
          publish({
            status: 'failed',
            error: new Error('Could not connect to the sign-in service. Please try again.', { cause }),
          });
        },
      );
    },
    subscribe(onChange) {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => state,
    login() {
      rememberAccountActivity();
      return keycloak.login({ redirectUri });
    },
    register: () => keycloak.register({ redirectUri }),
    logout: () => keycloak.logout({ redirectUri }),
    async loadAccessToken() {
      if (!keycloak.authenticated) return null;
      return keycloak.updateToken(MIN_TOKEN_VALIDITY_SECONDS).then(
        () => keycloak.token ?? null,
        (cause: unknown) => {
          // keycloak-js clears the token when the provider answers that the session ended. Any other failure is transient.
          if (!keycloak.authenticated) return null;
          throw cause;
        },
      );
    },
  };
}
