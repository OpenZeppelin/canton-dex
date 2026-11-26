import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useSyncExternalStore } from 'react';
import { ErrorBanner, useAction, useAsync } from './app/async';
import { useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import venueMark from './assets/venue-mark.svg';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { OperatorOnboarding } from './features/onboarding/OperatorOnboarding';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';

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

function AppContent({ auth, client, state, identity }: AppProps & { state: AuthState; identity: string | null }) {
  const wallet = useWalletConnection();
  const authAction = useAction((name: 'login' | 'register' | 'logout') => {
    if (name === 'logout') wallet.disconnect();
    return auth[name]();
  });

  return (
    <div className="min-h-screen">
      <header className="venue-header">
        <div>
          <img src={venueMark} alt="Canton DEX" width={96} height={96} />
          <span className="font-semibold">Canton DEX</span>
          {identity && (
            <Button
              variant="secondary"
              size="sm"
              disabled={authAction.pending}
              onClick={() => {
                void authAction.perform('logout');
              }}
            >
              Sign out
            </Button>
          )}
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
              <Button
                disabled={authAction.pending}
                onClick={() => {
                  void authAction.perform('login');
                }}
              >
                Sign in
              </Button>
              <Button
                variant="secondary"
                disabled={authAction.pending}
                onClick={() => {
                  void authAction.perform('register');
                }}
              >
                Create an account
              </Button>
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
      {profile.data.role === 'OPERATOR' ? <OperatorOnboarding client={client} /> : <TraderOnboarding client={client} />}
    </div>
  );
}
