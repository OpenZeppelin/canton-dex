/**
 * Identifies the user and chooses a workspace.
 *
 * @remarks
 * Application roles come from the DEX account model. The login subject also identifies the
 * trader's Ledger API user; it is not the party. The backend relays the trader token to register,
 * prepare and execute. Ledger-user rights, Daml controllers and external-party signatures are
 * separate authorization checks.
 *
 * @packageDocumentation
 */
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AuthAdapter, AuthState } from '../auth/types';
import type { DemoApi, DemoControls, DexBackend, Identity } from '../lib/api/demo';
import type { DexClient } from '../lib/api/port';
import type { Profile } from '../lib/api/types';
import type { CantonWallet } from '../wallet/types';
import { useAction, useAsync } from './useAsync';
import { SignedSubmissionsProvider } from './signedSubmissions';
import { NotificationProvider } from './notifications';
import { WalletConnectionProvider } from './walletConnection';

const ClientContext = createContext<DexClient | null>(null);
const WalletContext = createContext<CantonWallet | null>(null);
const DemoApiContext = createContext<DemoApi | null>(null);
const ControlsContext = createContext<DemoControls | null>(null);
const SessionContext = createContext<Session | null>(null);
const KeyIndexContext = createContext<[number, (keyIndex: number) => void] | null>(null);

export interface Session {
  /** How the signed-in identity was established. */
  mode: 'demo' | 'keycloak';
  /** The caller as the backend describes them, including their role. */
  current: Profile | undefined;
  loading: boolean;
  /** Present only where several actors can be chosen, as in the demo selector. */
  identities?: Identity[];
  switchTo?: (accountId: string) => void;
  /** Real sign-in surface. Absent in demo mode. */
  auth?: AuthState;
  login?: () => void;
  register?: () => void;
  logout?: () => void;
  authActionError?: Error;
  authActionPending?: boolean;
  /** The client could not say who the caller is. */
  profileError?: Error;
  retryProfile?: () => void;
}

/** Business screens and hooks reach the venue's surface only through this. */
export function useDexClient(): DexClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error('useDexClient requires a DexProvider');
  return client;
}

/** The same client, or null before anyone is signed in, for the reads the shell makes itself. */
export function useSignedInClient(): DexClient | null {
  return useContext(ClientContext);
}

/**
 * The reader's own wallet. Null in the demo, which is what stops a simulated
 * world from ever opening MetaMask.
 */
export function useWallet(): CantonWallet | null {
  return useContext(WalletContext);
}

/**
 * The surfaces only the demo has. Null in real mode, which is what tells a
 * screen it has no business rendering simulated pools or swaps.
 */
export function useDemoApi(): DemoApi | null {
  return useContext(DemoApiContext);
}

/**
 * The demo surfaces, for a screen the real mode never routes to. Reaching for
 * this outside the demo is a wiring mistake, so it fails loudly.
 */
export function requireDemoApi(): DemoApi {
  const demo = useContext(DemoApiContext);
  if (!demo) throw new Error('requireDemoApi is only available in demo mode');
  return demo;
}

/** Null whenever no demo controls are wired, as with the real client. */
export function useDemoControls(): DemoControls | null {
  return useContext(ControlsContext);
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession requires a DexProvider');
  return session;
}

/**
 * The Canton key index the reader's wallet derives, held for the session so
 * the index a party was registered at carries to every screen that signs.
 */
export function useKeyIndex(): [number, (keyIndex: number) => void] {
  const keyIndex = useContext(KeyIndexContext);
  if (!keyIndex) throw new Error('useKeyIndex requires a DexProvider');
  return keyIndex;
}

/**
 * Neutral provider. It takes a client that is already built and a session that
 * is already resolved, so the real client is injected without demo controls and
 * without enumerating actors.
 */
export function DexProvider({
  client,
  session,
  controls = null,
  demo = null,
  wallet = null,
  children,
}: {
  client: DexClient | null;
  session: Session;
  controls?: DemoControls | null;
  demo?: DemoApi | null;
  wallet?: CantonWallet | null;
  children: ReactNode;
}) {
  const keyIndex = useState(0);
  const [connection, setConnection] = useState({ client, generation: 0 });
  if (connection.client !== client) {
    setConnection({ client, generation: connection.generation + 1 });
  }
  return (
    <ControlsContext.Provider value={controls}>
      <DemoApiContext.Provider value={demo}>
        <WalletContext.Provider value={wallet}>
          <SessionContext.Provider value={session}>
            <KeyIndexContext.Provider value={keyIndex}>
              <ClientContext.Provider value={client}>
                {/* Session changes intentionally remount pages and feeds: forms,
                    baselines and notification history belong to that session. */}
                <NotificationProvider
                  key={`${session.mode}:${session.current?.accountId ?? 'anonymous'}:${session.current?.role ?? ''}:${connection.generation}`}
                >
                  <WalletConnectionProvider
                    wallet={wallet}
                    enabled={session.mode === 'keycloak' && session.current?.role === 'TRADER'}
                  >
                    <SignedSubmissionsProvider client={client}>{children}</SignedSubmissionsProvider>
                  </WalletConnectionProvider>
                </NotificationProvider>
              </ClientContext.Provider>
            </KeyIndexContext.Provider>
          </SessionContext.Provider>
        </WalletContext.Provider>
      </DemoApiContext.Provider>
    </ControlsContext.Provider>
  );
}

/** The caller's profile always comes from the client, never from a token claim. */
function useProfile(client: DexClient | null) {
  return useAsync((signal) => (client ? client.me({ signal }) : Promise.resolve(undefined)), [client], {
    enabled: client !== null,
  });
}

/**
 * Offline wiring for UI work. An in-page selector chooses the actor, one shared
 * demo world backs every choice, and no network is involved.
 */
export function DemoRuntime({ backend, children }: { backend: DexBackend; children: ReactNode }) {
  const identities = useAsync(() => backend.controls.listIdentities(), [backend]);
  const [accountId, setAccountId] = useState<string>();

  const available = useMemo(() => identities.data ?? [], [identities.data]);
  const active = available.find((identity) => identity.accountId === accountId) ?? available[0];
  const activeAccountId = active?.accountId;
  const bound = useMemo(
    () => (activeAccountId !== undefined ? backend.clientFor(activeAccountId) : null),
    [backend, activeAccountId],
  );
  const profile = useProfile(bound?.client ?? null);

  const session = useMemo<Session>(
    () => ({
      mode: 'demo',
      current: profile.data,
      loading: identities.loading || profile.loading,
      identities: available,
      switchTo: setAccountId,
      profileError: profile.error,
      retryProfile: profile.reload,
    }),
    [profile.data, profile.loading, profile.error, profile.reload, identities.loading, available],
  );

  return (
    // Keyed on the actor, so switching identity drops the previous actor's
    // screens at once rather than when their replacement's profile lands.
    <DexProvider
      key={active?.accountId ?? 'none'}
      client={bound?.client ?? null}
      demo={bound?.demo ?? null}
      session={session}
      controls={backend.controls}
    >
      {children}
    </DexProvider>
  );
}

/**
 * Real sign-in against the identity provider, with the venue serving the
 * business data.
 *
 * The profile comes from the API, so a valid identity the venue has not seen
 * before is provisioned by the backend rather than matched against a fixture.
 * A failed sign-in never falls back to the demo, and nobody can act as anyone
 * else.
 */
export function KeycloakRuntime({
  auth,
  client,
  wallet,
  children,
}: {
  auth: AuthAdapter;
  client: DexClient;
  wallet: CantonWallet;
  children: ReactNode;
}) {
  const [state, setState] = useState<AuthState>({
    status: 'starting',
    principal: null,
    error: null,
  });

  useEffect(() => {
    void auth.start(setState);
  }, [auth]);

  // Keyed on who is signed in, so a different principal, or none, rebuilds the
  // profile and every screen under it in the same commit. Nothing the previous
  // caller loaded can be on screen afterwards, and their reads are aborted.
  const principal = state.status === 'authenticated' ? state.principal : null;
  const identity = principal ? `${principal.issuer}|${principal.subject}` : 'anonymous';
  // A session the provider calls authenticated but cannot name is nobody: it
  // could not be told apart from the next one, so it is not signed in.
  const usable: AuthState =
    state.status === 'authenticated' && !principal ? { status: 'anonymous', principal: null, error: null } : state;

  return (
    <SignedInSession
      key={identity}
      auth={auth}
      client={client}
      wallet={wallet}
      state={usable}
      signedIn={principal !== null}
    >
      {children}
    </SignedInSession>
  );
}

function SignedInSession({
  auth,
  client,
  wallet,
  state,
  signedIn,
  children,
}: {
  auth: AuthAdapter;
  client: DexClient;
  wallet: CantonWallet;
  state: AuthState;
  /** Decided with the key above, so the two can never disagree. */
  signedIn: boolean;
  children: ReactNode;
}) {
  const profile = useProfile(signedIn ? client : null);
  const authAction = useAction(
    async (kind: 'login' | 'register' | 'logout') => {
      await auth[kind]();
    },
    { observe: false },
  );

  const session = useMemo<Session>(
    () => ({
      mode: 'keycloak',
      current: profile.data,
      loading: state.status === 'starting' || (signedIn && profile.loading && profile.data === undefined),
      auth: state,
      login: () => void authAction.perform('login'),
      register: () => void authAction.perform('register'),
      logout: () => void authAction.perform('logout'),
      authActionError: authAction.error,
      authActionPending: authAction.pending,
      profileError: profile.error,
      retryProfile: profile.reload,
    }),
    [
      authAction.perform,
      authAction.error,
      authAction.pending,
      state,
      signedIn,
      profile.data,
      profile.loading,
      profile.error,
      profile.reload,
    ],
  );

  return (
    <DexProvider client={signedIn ? client : null} session={session} wallet={wallet}>
      {children}
    </DexProvider>
  );
}
