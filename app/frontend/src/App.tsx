import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useState, useSyncExternalStore, type ComponentProps } from 'react';
import { ErrorBanner, useAction, useAsync } from './app/async';
import { NavbarWallet, useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import { Faucet } from './features/faucet/Faucet';
import venueMark from './assets/venue-mark.svg';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import type { ApplicationFields } from './features/onboarding/ApplicationForm';
import { OperatorOnboarding } from './features/onboarding/OperatorOnboarding';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';
import { TraderPools } from './features/pools/TraderPools';

interface AppProps {
  auth: AuthAdapter;
  client: DexClient;
}

export function App({ auth, client }: AppProps) {
  const state = useSyncExternalStore(auth.subscribe, auth.getSnapshot);
  // Keys the signed-in screens and the wallet session, so nothing of one login survives into the next.
  const identity = state.status === 'authenticated' ? JSON.stringify([state.issuer, state.subject]) : null;
  return (
    <WalletConnectionProvider identity={identity}>
      <AppContent key={identity ?? 'anonymous'} auth={auth} client={client} state={state} identity={identity} />
    </WalletConnectionProvider>
  );
}

type AuthAction = 'login' | 'register' | 'logout';

function AppContent({ auth, client, state, identity }: AppProps & { state: AuthState; identity: string | null }) {
  const wallet = useWalletConnection();
  const profile = useAsync((signal) => client.loadProfile({ signal }), { enabled: identity !== null });
  const page = useSyncExternalStore(subscribeToPage, getCurrentPage);
  const trader = profile.data?.role === 'TRADER';
  const authAction = useAction((name: AuthAction) => {
    if (name === 'logout') wallet.disconnect();
    return auth[name]();
  });
  const renderAuthButton = (name: AuthAction, label: string, props?: ComponentProps<typeof Button>) => (
    <Button
      disabled={authAction.pending}
      onClick={() => {
        void authAction.perform(name);
      }}
      {...props}
    >
      {label}
    </Button>
  );

  return (
    <div className="min-h-screen">
      <header className="venue-header">
        <div>
          <img src={venueMark} alt="OpenZeppelin" width={38} height={43} />
          <span className="font-semibold">Canton DEX</span>
          {trader && (
            <nav aria-label="Trader navigation">
              {pages.map((name) => (
                <Button key={name} asChild variant="ghost" size="sm">
                  <a href={'#' + name.toLowerCase()} aria-current={page === name ? 'page' : undefined}>
                    {name}
                  </a>
                </Button>
              ))}
              <NavbarWallet />
            </nav>
          )}
          {state.status === 'authenticated' && state.username && (
            <span className="venue-username" title="Signed-in username">
              @{state.username}
            </span>
          )}
          {identity && renderAuthButton('logout', 'Sign out', { variant: 'secondary', size: 'sm' })}
        </div>
      </header>
      <main className="venue-main">
        <ErrorBanner error={authAction.error} />
        {trader && <ErrorBanner error={wallet.error} />}
        {state.status === 'starting' ? (
          <p role="status">Starting…</p>
        ) : state.status === 'failed' ? (
          <ErrorBanner
            error={state.error}
            title="Could not sign in"
            onRetry={() => {
              window.location.reload();
            }}
          />
        ) : identity ? (
          profile.error ? (
            <ErrorBanner error={profile.error} title="Could not load your account" onRetry={profile.reload} />
          ) : profile.data ? (
            <div className="grid gap-6">
              <p className="workspace-identity">{profile.data.displayName}</p>
              {trader ? <TraderWorkspace page={page} client={client} /> : <OperatorOnboarding client={client} />}
            </div>
          ) : (
            <p role="status">Loading your account…</p>
          )
        ) : (
          <Card className="sign-in-panel">
            <CardHeader>
              <h1>Sign in to Canton DEX</h1>
            </CardHeader>
            <CardContent className="grid gap-3">
              {renderAuthButton('login', 'Sign in')}
              {renderAuthButton('register', 'Create an account', { variant: 'secondary' })}
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}

const pages = ['Account', 'Faucet', 'Pools'] as const;

function getCurrentPage() {
  return pages.find((name) => '#' + name.toLowerCase() === window.location.hash) ?? 'Account';
}

function subscribeToPage(listener: () => void) {
  window.addEventListener('hashchange', listener);
  return () => {
    window.removeEventListener('hashchange', listener);
  };
}

/**
 * Shows the trader's current page. A page is mounted only while it is on screen, so it reads fresh data on
 * every visit. What the trader typed and must find again is kept here. Only the faucet stays mounted behind
 * another page, until its claim in progress ends.
 */
function TraderWorkspace({ page, client }: { page: (typeof pages)[number]; client: DexClient }) {
  const [claimInProgress, setClaimInProgress] = useState(false);
  const [applicationDraft, setApplicationDraft] = useState<ApplicationFields>();
  return (
    <>
      {(page === 'Faucet' || claimInProgress) && (
        <div hidden={page !== 'Faucet'}>
          <Faucet client={client} onClaimActive={setClaimInProgress} />
        </div>
      )}
      {page === 'Account' && (
        <TraderOnboarding
          client={client}
          applicationDraft={applicationDraft}
          onApplicationDraftChange={setApplicationDraft}
        />
      )}
      {page === 'Pools' && <TraderPools client={client} />}
    </>
  );
}
