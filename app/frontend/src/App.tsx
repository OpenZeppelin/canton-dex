import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useState, useSyncExternalStore, type ComponentProps } from 'react';
import { ErrorBanner, useAction, useAsync } from './app/async';
import { NavbarWallet, useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import { Faucet } from './features/faucet/Faucet';
import venueMark from './assets/venue-mark.svg';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { OperatorOnboarding } from './features/onboarding/OperatorOnboarding';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';
import { OperatorDepositRequests } from './features/pools/OperatorDepositRequests';
import { TraderPools } from './features/pools/TraderPools';
import { useRecordDepositRequest, type RecordDepositRequest } from './features/pools/useRecordDepositRequest';
import { OperatorWithdrawalRequests } from './features/pools/OperatorWithdrawalRequests';
import { useRecordWithdrawalRequest, type RecordWithdrawalRequest } from './features/pools/useRecordWithdrawalRequest';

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
  const recordDepositRequest = useRecordDepositRequest(client);
  const recordWithdrawalRequest = useRecordWithdrawalRequest(client);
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
          {trader && !profile.error && (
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
          <>
            <ErrorBanner error={profile.error} title="Could not load your account" onRetry={profile.reload} />
            {!profile.data && !profile.error && <p role="status">Loading your account…</p>}
            {profile.data && (trader || !profile.error) && (
              <div className="grid gap-6" hidden={Boolean(profile.error)}>
                <p className="workspace-identity">{profile.data.displayName}</p>
                {trader ? (
                  <TraderWorkspace
                    page={page}
                    client={client}
                    profileAvailable={!profile.error}
                    recordDepositRequest={recordDepositRequest}
                    recordWithdrawalRequest={recordWithdrawalRequest}
                  />
                ) : (
                  <OperatorWorkspace client={client} />
                )}
              </div>
            )}
          </>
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

function TraderWorkspace({
  page,
  client,
  profileAvailable,
  recordDepositRequest,
  recordWithdrawalRequest,
}: {
  page: (typeof pages)[number];
  client: DexClient;
  profileAvailable: boolean;
  recordDepositRequest: RecordDepositRequest;
  recordWithdrawalRequest: RecordWithdrawalRequest;
}) {
  const [claimInProgress, setClaimInProgress] = useState(false);
  return (
    <>
      {profileAvailable && (page === 'Faucet' || claimInProgress) && (
        <div hidden={page !== 'Faucet'}>
          <Faucet client={client} onClaimActive={setClaimInProgress} />
        </div>
      )}
      {page !== 'Faucet' && (
        <div hidden={page !== 'Account'}>
          <TraderOnboarding client={client} active={profileAvailable && page === 'Account'} />
        </div>
      )}
      {page === 'Pools' && (
        <TraderPools
          client={client}
          recordDepositRequest={recordDepositRequest}
          recordWithdrawalRequest={recordWithdrawalRequest}
        />
      )}
    </>
  );
}

function OperatorWorkspace({ client }: { client: DexClient }) {
  const [section, setSection] = useState('Onboarding');
  return (
    <>
      <nav aria-label="Operator" className="flex gap-2">
        {['Onboarding', 'Deposit requests', 'Withdrawal requests'].map((label) => (
          <Button
            key={label}
            type="button"
            variant={section === label ? 'secondary' : 'ghost'}
            aria-current={section === label ? 'page' : undefined}
            onClick={() => {
              setSection(label);
            }}
          >
            {label}
          </Button>
        ))}
      </nav>
      <div hidden={section !== 'Onboarding'}>
        <OperatorOnboarding client={client} />
      </div>
      {section === 'Deposit requests' && <OperatorDepositRequests client={client} />}
      {section === 'Withdrawal requests' && <OperatorWithdrawalRequests client={client} />}
    </>
  );
}
