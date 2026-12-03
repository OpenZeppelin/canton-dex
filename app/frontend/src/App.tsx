import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useState, useSyncExternalStore, type ComponentProps } from 'react';
import { ErrorBanner, useAction, useAsync } from './app/async';
import { useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import venueMark from './assets/venue-mark.svg';
import type { AuthAdapter, AuthState } from './auth/keycloak';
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
      <AppContent auth={auth} client={client} state={state} identity={identity} />
    </WalletConnectionProvider>
  );
}

type AuthAction = 'login' | 'register' | 'logout';

function AppContent({ auth, client, state, identity }: AppProps & { state: AuthState; identity: string | null }) {
  const { connection } = useWalletConnection();
  const authAction = useAction((name: AuthAction) => {
    if (name === 'logout') connection.disconnect();
    return auth[name]();
  });
  const authButton = (name: AuthAction, label: string, props?: ComponentProps<typeof Button>) => (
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
          <img src={venueMark} alt="Canton DEX" width={96} height={96} />
          <span className="font-semibold">Canton DEX</span>
          {identity && authButton('logout', 'Sign out', { variant: 'secondary', size: 'sm' })}
        </div>
      </header>
      <main className="venue-main">
        <ErrorBanner error={authAction.error} />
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
          <SignedInApp key={identity} client={client} />
        ) : (
          <Card className="sign-in-panel">
            <CardHeader>
              <h1>Sign in to Canton DEX</h1>
            </CardHeader>
            <CardContent className="grid gap-3">
              {authButton('login', 'Sign in')}
              {authButton('register', 'Create an account', { variant: 'secondary' })}
            </CardContent>
          </Card>
        )}
      </main>
    </div>
  );
}

function SignedInApp({ client }: { client: DexClient }) {
  const profile = useAsync((signal) => client.me({ signal }));
  if (profile.error)
    return <ErrorBanner error={profile.error} title="Could not load your account" onRetry={profile.reload} />;
  if (!profile.data) return <p role="status">Loading your account…</p>;
  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground">{profile.data.displayName}</p>
      {profile.data.role === 'OPERATOR' ? <OperatorOnboarding client={client} /> : <TraderApp client={client} />}
    </div>
  );
}

function TraderApp({ client }: { client: DexClient }) {
  const [showPools, setShowPools] = useState(false);
  return (
    <>
      <nav aria-label="Trader" className="flex gap-2">
        <Button
          type="button"
          variant={showPools ? 'ghost' : 'secondary'}
          aria-current={showPools ? undefined : 'page'}
          onClick={() => {
            setShowPools(false);
          }}
        >
          Onboarding
        </Button>
        <Button
          type="button"
          variant={showPools ? 'secondary' : 'ghost'}
          aria-current={showPools ? 'page' : undefined}
          onClick={() => {
            setShowPools(true);
          }}
        >
          Pools
        </Button>
      </nav>
      <div hidden={showPools}>
        <TraderOnboarding client={client} />
      </div>
      {showPools && <TraderPools client={client} />}
    </>
  );
}
