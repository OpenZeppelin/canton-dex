import type { DexClient } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { ArrowLeftRight, Download, Droplets, Layers, Upload, UserCheck, UserRound } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBanner, useAction, useAsync } from './app/async';
import { useTabFade } from './app/tabFade';
import { NavbarWallet, useWalletConnection, WalletConnectionProvider } from './app/walletConnection';
import { Faucet } from './features/faucet/Faucet';
import venueMark from './assets/venue-mark.svg';
import { AccountActivity } from './features/activity/AccountActivity';
import type { AuthAdapter, AuthState } from './auth/keycloak';
import { OperatorOnboarding } from './features/onboarding/OperatorOnboarding';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';
import { useOnboardings } from './features/onboarding/useOnboardings';
import { OperatorDepositRequests } from './features/pools/OperatorDepositRequests';
import { VenuePools } from './features/pools/VenuePools';
import { OperatorSwapRequests } from './features/pools/OperatorSwapRequests';
import { TraderPools } from './features/pools/TraderPools';
import { OperatorWithdrawalRequests } from './features/pools/OperatorWithdrawalRequests';
import { usePermittedRead } from './features/pools/usePermittedRead';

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
  const [page, setPage] = useState(getCurrentPage);
  // The operator's tabs render here from the workspace, which keeps their state.
  const [operatorNavSlot, setOperatorNavSlot] = useState<HTMLDivElement | null>(null);
  const { panel: pagePanel, selectTab: selectPage } = useTabFade(page, setPage);
  useEffect(() => {
    const showHashPage = () => {
      selectPage(getCurrentPage());
    };
    // A hash change before the subscription shows as well.
    showHashPage();
    return subscribeToPage(showHashPage);
  }, [selectPage]);
  const trader = profile.data?.role === 'TRADER';
  const authAction = useAction((name: AuthAction) => {
    if (name === 'logout') wallet.disconnect();
    return auth[name]();
  });
  const signedOut = state.status === 'anonymous';
  const renderAuthButton = (name: AuthAction, label: ReactNode, props?: ComponentProps<typeof Button>) => (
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
      <header className="venue-header" hidden={signedOut}>
        <div>
          <img src={venueMark} alt="OpenZeppelin" width={38} height={43} />
          <span className="font-semibold">Canton DEX</span>
          {trader && !profile.error && (
            <nav aria-label="Trader navigation">
              {pages.map((name) => {
                const Icon = pageIcons[name];
                return (
                  <Button key={name} asChild variant="ghost" className="operator-tab">
                    <a href={'#' + name.toLowerCase()} aria-current={page === name ? 'page' : undefined}>
                      <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
                      {name}
                    </a>
                  </Button>
                );
              })}
              <NavbarWallet />
            </nav>
          )}
          <div ref={setOperatorNavSlot} className="contents" />
          {state.status === 'authenticated' && state.username && (
            <span className="venue-username" title="Signed-in username">
              @{state.username}
            </span>
          )}
          {identity && renderAuthButton('logout', 'Sign out', { variant: 'secondary', size: 'sm' })}
        </div>
      </header>
      <main className={signedOut ? 'venue-welcome' : 'venue-main'}>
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
                {trader && (
                  <div ref={pagePanel} className="grid gap-6">
                    <TraderWorkspace page={page} client={client} profileAvailable={!profile.error} />
                  </div>
                )}
                {profile.data.role === 'OPERATOR' && (
                  <OperatorWorkspace client={client} identity={identity} navSlot={operatorNavSlot} />
                )}
                {profile.data.role === 'DVV' && <VenuePools key={profile.data.partyId} client={client} role="DVV" />}
              </div>
            )}
          </>
        ) : (
          <section className="sign-in-panel" aria-labelledby="welcome-title">
            <div className="sign-in-mark">
              <img className="h-15" src={venueMark} alt="OpenZeppelin" />
            </div>
            <h1 id="welcome-title">Canton DEX</h1>
            <Card className="sign-in-card">
              <CardHeader className="sign-in-card-header">
                <h2>Sign in to continue</h2>
              </CardHeader>
              <CardContent className="sign-in-actions">
                {renderAuthButton(
                  'login',
                  <>
                    Sign in <span aria-hidden="true">→</span>
                  </>,
                )}
                {renderAuthButton('register', 'Create an account', { variant: 'secondary' })}
              </CardContent>
            </Card>
            <p className="sign-in-footnote">Built on Canton Network</p>
          </section>
        )}
      </main>
    </div>
  );
}

const pages = ['Account', 'Faucet', 'Pools'] as const;
const pageIcons = { Account: UserRound, Faucet: Droplets, Pools: Layers };

// Any other fragment opens Account, such as #account-activity for its activity.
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
}: {
  page: (typeof pages)[number];
  client: DexClient;
  profileAvailable: boolean;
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
      {page === 'Pools' && <TraderPools client={client} />}
      {page === 'Account' && profileAvailable && <AccountActivity client={client} />}
    </>
  );
}

const operatorSections = [
  { label: 'Onboarding', Icon: UserCheck },
  { label: 'Pools', Icon: Layers },
  { label: 'Deposits', Icon: Download },
  { label: 'Withdrawals', Icon: Upload },
  { label: 'Swaps', Icon: ArrowLeftRight },
] as const;

function OperatorWorkspace({
  client,
  identity,
  navSlot,
}: {
  client: DexClient;
  identity: string;
  navSlot: HTMLElement | null;
}) {
  const [section, setSection] = useState<(typeof operatorSections)[number]['label']>('Onboarding');
  const { panel: sectionPanel, selectTab: selectSection } = useTabFade(section, setSection);
  const [unseenOnboardings, setUnseenOnboardings] = useState(0);
  // One read of the onboardings serves the review queue and the access of each pool.
  const onboardings = useOnboardings(client);
  // The review queue, its count and the pool pages show no trader of a read that the venue refused, also after a later
  // failure of another kind.
  const permittedOnboardings = usePermittedRead(onboardings);
  const onboardingLabel = unseenOnboardings > 0 ? `Onboarding (${String(unseenOnboardings)})` : 'Onboarding';
  return (
    <>
      {navSlot &&
        createPortal(
          <nav aria-label="Operator">
            {operatorSections.map(({ label, Icon }) => (
              <Button
                key={label}
                type="button"
                variant="ghost"
                className="operator-tab"
                aria-current={section === label ? 'page' : undefined}
                onClick={() => {
                  selectSection(label);
                }}
              >
                <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
                {label === 'Onboarding' ? onboardingLabel : label}
              </Button>
            ))}
          </nav>,
          navSlot,
        )}
      <div ref={sectionPanel} className="grid gap-6">
        <div hidden={section !== 'Onboarding'}>
          <OperatorOnboarding
            client={client}
            identity={identity}
            onboardings={permittedOnboardings}
            onUnseenCountChange={setUnseenOnboardings}
          />
        </div>
        {section === 'Pools' && <VenuePools client={client} role="OPERATOR" onboardings={permittedOnboardings} />}
        {section === 'Deposits' && <OperatorDepositRequests client={client} />}
        {section === 'Withdrawals' && <OperatorWithdrawalRequests client={client} />}
        {section === 'Swaps' && <OperatorSwapRequests client={client} />}
      </div>
    </>
  );
}
