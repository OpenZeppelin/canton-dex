import type { DexClient } from '@canton-dex/client';
import { Banner, Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useEffect, useState } from 'react';
import { Mark } from './app/Mark';
import { useAction, useAsync } from './app/useAsync';
import { useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import type { AuthAdapter, AuthState } from './auth/types';
import { OperatorOnboarding } from './features/onboarding/OperatorOnboarding';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';
import { WalletPicker } from './features/onboarding/WalletPicker';

type AppProps = { auth: AuthAdapter; client: DexClient };

export function App({ auth, client }: AppProps) {
  const [state, setState] = useState<AuthState>({ status: 'starting', principal: null, error: null });

  useEffect(() => {
    let active = true;
    void auth.start((next) => { if (active) setState(next); });
    return () => { active = false; };
  }, [auth]);

  const principal = state.status === 'authenticated' ? state.principal : null;
  const identity = principal ? JSON.stringify([principal.issuer, principal.subject]) : null;
  return (
    <WalletConnectionProvider identity={identity}>
      <AppContent auth={auth} client={client} state={state} identity={identity} />
    </WalletConnectionProvider>
  );
}

function AppContent({ auth, client, state, identity }: AppProps & { state: AuthState; identity: string | null }) {
  const wallet = useWalletConnection();
  const action = useAction((name: 'login' | 'register' | 'logout') => {
    if (name === 'logout') wallet.disconnect();
    return auth[name]();
  });
  return (
    <div className="min-h-screen">
      <header className="venue-header">
        <div>
          <Mark />
          <span className="font-semibold">Canton DEX</span>
          {identity && (
            <Button variant="secondary" size="sm" disabled={action.pending} onClick={() => { void action.perform('logout'); }}>
              Sign out
            </Button>
          )}
        </div>
      </header>
      <main className="venue-main">
        {action.error && <Banner variant="error" dismissible={false}>{action.error.message}</Banner>}
        {state.status === 'starting' ? <p role="status">Starting…</p> : state.status === 'failed' ? (
          <Banner variant="error" title="Could not sign in" dismissible={false}>
            {state.error?.message}
            <Button variant="link" onClick={() => { window.location.reload(); }}>Try again</Button>
          </Banner>
        ) : identity ? (
          <SignedInApp key={identity} client={client} />
        ) : (
          <Card className="sign-in-panel">
            <CardHeader><h1>Sign in to Canton DEX</h1></CardHeader>
            <CardContent className="grid gap-3">
              <Button disabled={action.pending} onClick={() => { void action.perform('login'); }}>Sign in</Button>
              <Button variant="secondary" disabled={action.pending} onClick={() => { void action.perform('register'); }}>
                Create an account
              </Button>
            </CardContent>
          </Card>
        )}
      </main>
      <WalletPicker />
    </div>
  );
}

function SignedInApp({ client }: { client: DexClient }) {
  const profile = useAsync((signal) => client.me({ signal }), [client]);

  if (profile.error) {
    return (
      <Banner variant="error" title="Could not load your account" dismissible={false}>
        {profile.error.message} <Button variant="link" onClick={profile.reload}>Try again</Button>
      </Banner>
    );
  }
  if (!profile.data) return <p role="status">Loading your account…</p>;

  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground">{profile.data.displayName}</p>
      {profile.data.role === 'OPERATOR' ? <OperatorOnboarding client={client} />
        : profile.data.role === 'TRADER' ? <TraderOnboarding client={client} />
          : <p>There is no onboarding workspace for this account.</p>}
    </div>
  );
}
