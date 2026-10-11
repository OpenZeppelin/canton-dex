import { Banner, Button } from '@openzeppelin/ui-components';
import { lazy, Suspense, useRef, useState, type ReactElement } from 'react';
import { useDemoApi, useDemoControls, useSession, type Session } from './app/runtime';
import { Sidebar } from './app/Sidebar';
import { Mark } from './app/Mark';
import { useDocsRoute } from './app/useDocsRoute';
import {
  POSITIONS_SECTION_LABEL,
  TRADE_SECTION_LABEL,
  sectionOf,
  sectionViews,
  useWorkspaceLocation,
  type Section,
  type View,
} from './app/workspaceLocation';
import type { AsyncResult } from './app/useAsync';
import { useTheme } from './app/useTheme';
import { NotificationEvents } from './app/NotificationEvents';
import type { NotificationDestination } from './app/notifications';
import type { NextStepTarget } from './features/dashboard/nextStep';
import { TraderDashboard } from './features/dashboard/TraderDashboard';
import { ActivePools } from './features/governance/ActivePools';
import { useGovernance } from './features/governance/Governance';
import { OperatorAccess } from './features/governance/OperatorAccess';
import { SuccessionInvitation } from './features/governance/SuccessionInvitation';
import { hasSuccessionInvitation } from './features/governance/succession';
import { LiquidityDesk } from './features/liquidity/LiquidityDesk';
import { OperatorOnboardingDetail } from './features/onboarding/OperatorOnboardingDetail';
import { OperatorOnboardingList } from './features/onboarding/OperatorOnboardingList';
import { TraderOnboarding } from './features/onboarding/TraderOnboarding';
import { OperatorPools } from './features/pools/OperatorPools';
import { VenuePools } from './features/pools/VenuePools';
import { TraderPools } from './features/pools/TraderPools';
import { TraderPoolPage } from './features/pools/TraderPoolPage';
import { NewPoolProposals } from './features/pools/NewPoolProposals';
import { PoolMarket } from './features/market/PoolMarket';
import { ProposalDetail } from './features/pools/ProposalDetail';
import { OperatorSettlement } from './features/settlement/OperatorSettlement';
import { Faucet } from './features/tokens/Faucet';
import { FAUCET_SECTION } from './features/tokens/navigation';
import { SwapDesk } from './features/swap/SwapDesk';
import { SwapRequestFlow } from './features/swap/SwapRequestFlow';
import { KeyIndexPage } from './features/wallet/KeyIndexPage';
import type { GovernanceStatus, Role } from './lib/api/types';
import { roleLabels } from './lib/labels';
import { Card } from './ui/Card';
import { SelectControl } from './ui/Field';
import { TextLink } from './ui/Link';
import { AsyncSection, EmptyState, Loading } from './ui/States';
import { NotificationBell, NotificationToast } from './ui/NotificationBell';

/** Loaded on first visit, so the docs stay out of the trading bundle. */
const DocsPage = lazy(() =>
  import('./features/docs/DocsPage').then((module) => ({
    default: module.DocsPage,
  })),
);

type NavItem = { id: Section; label: string; group?: string; parent?: Section };

/**
 * Successor invitations open from notifications; governance belongs to DVV.
 * The demo has no liquidity or settlement backend.
 */
function navFor(role: Role, simulated: boolean, operating: boolean): readonly NavItem[] {
  if (role === 'DVV')
    return [
      { id: 'new-pool-proposals', label: 'New pool proposals' },
      { id: 'active-pools', label: 'Active pools' },
    ];
  if (role === 'OPERATOR') {
    if (!operating) return [];
    const sections: NavItem[] = [
      { id: 'operator-onboardings', label: 'Onboarding requests' },
      { id: 'operator-pools', label: 'Pools' },
      { id: 'operator-access', label: 'Pool access' },
    ];
    if (!simulated) sections.push({ id: 'operator-settlement', label: 'Settlement' });
    return sections;
  }
  if (simulated)
    return [
      { id: 'trader-swap', label: TRADE_SECTION_LABEL },
      { id: 'trader-pools', label: 'Pools' },
      { id: 'trader-dashboard', label: 'Portfolio' },
      { id: 'trader-onboarding', label: 'Onboarding', group: 'Account' },
    ];
  return [
    { id: 'trader-swap', label: TRADE_SECTION_LABEL },
    { id: 'trader-pools', label: 'Pools' },
    { id: 'trader-liquidity', label: POSITIONS_SECTION_LABEL },
    { id: FAUCET_SECTION, label: 'Faucet' },
    { id: 'trader-dashboard', label: 'Account overview', group: 'Account' },
    {
      id: 'trader-onboarding',
      label: 'Onboarding',
      group: 'Account',
      parent: 'trader-dashboard',
    },
    {
      id: 'trader-key-index',
      label: 'Canton key index',
      group: 'Account',
      parent: 'trader-dashboard',
    },
  ];
}

export function App() {
  const session = useSession();
  const demo = useDemoApi();
  const controls = useDemoControls();
  const { dark, toggle } = useTheme();
  const notificationTrigger = useRef<HTMLButtonElement>(null);
  const [requestNoticeRevision, setRequestNoticeRevision] = useState(0);
  const { requested, navigate: setView } = useWorkspaceLocation(session);
  const { docs, open: openDocs, leave: leaveDocs } = useDocsRoute();
  const role = session.current?.role;
  const realLogin = session.mode === 'keycloak';
  // Demo mode is always signed in; real mode only once the provider says so.
  const signedIn = !realLogin || session.auth?.status === 'authenticated';

  const governance = useGovernance(
    demo === null && (role === 'DVV' || role === 'OPERATOR'),
    session.current?.accountId,
  );
  // Pool operators keep their workspace while another pool changes hands.
  const venue = governance.data;
  const operating = demo !== null || venue?.operating === true;

  // Resolved while rendering, not in an effect, so a role change never commits
  // one frame of the previous role's screen against the new account's client.
  const items = navFor(role ?? 'TRADER', demo !== null, operating);
  const invited =
    demo === null && role === 'OPERATOR' && hasSuccessionInvitation(venue, session.current?.partyId ?? undefined);
  const reachable =
    requested.name === 'succession-invitation' ? invited : items.some((item) => item.id === sectionOf(requested));
  const view: View = reachable ? requested : items[0] ? sectionViews[items[0].id] : { name: 'operator-home' };
  const selectSection = (id: Section) => {
    leaveDocs();
    if (view.name === 'trader-pool' && id === 'trader-pools') {
      setView({ name: id, search: view.search, yours: view.yours });
    } else if (view.name === 'operator-settlement' && id === 'operator-settlement' && view.poolId) {
      setView({ name: id });
    } else if (view.name !== id) setView(sectionViews[id]);
  };
  const navigateNotification = (destination: NotificationDestination) => {
    if (typeof destination === 'object') {
      if (destination.kind === 'settlement') {
        if (items.some((item) => item.id === 'operator-settlement')) {
          leaveDocs();
          setView({ name: 'operator-settlement', poolId: destination.poolId });
        }
        return;
      }
      if (items.some((item) => item.id === 'trader-liquidity')) {
        leaveDocs();
        setView({
          name: 'trader-liquidity',
          poolId: destination.poolId,
          requests: true,
          requestId: destination.requestId,
          activity: destination.type === 'swap' ? 'swaps' : destination.type === 'deposit' ? 'deposits' : 'withdrawals',
        });
        // Reopen the detail even if this request's dialog was already closed.
        setRequestNoticeRevision((revision) => revision + 1);
      }
      return;
    }
    if (destination === 'swap-activity') {
      if (items.some((item) => item.id === 'trader-liquidity')) {
        leaveDocs();
        setView({ name: 'trader-liquidity', requests: true, activity: 'swaps' });
      }
      return;
    }
    if (destination === 'succession-invitation') {
      if (invited) {
        leaveDocs();
        setView({ name: destination });
      }
      return;
    }
    if (!items.some((item) => item.id === destination)) return;
    if (destination === 'operator-settlement' && view.name === destination) {
      leaveDocs();
      return;
    }
    selectSection(destination);
  };
  const canNavigateNotification = (destination: NotificationDestination) =>
    destination === 'succession-invitation'
      ? invited
      : items.some(
          (item) =>
            item.id ===
            (typeof destination === 'object'
              ? destination.kind === 'settlement'
                ? 'operator-settlement'
                : 'trader-liquidity'
              : destination === 'swap-activity'
                ? 'trader-liquidity'
                : destination),
        );
  const notificationBell =
    session.current && signedIn ? (
      <NotificationBell
        onNavigate={navigateNotification}
        canNavigate={canNavigateNotification}
        triggerRef={notificationTrigger}
      />
    ) : null;

  return (
    <div className="dx-app flex min-h-screen flex-col wide:h-screen wide:min-h-0">
      {session.current && signedIn ? (
        <NotificationEvents governance={governance} sections={items.map((item) => item.id)} />
      ) : null}
      {/* Only the demo needs a standing warning: everything it shows is made
          up. In real mode the screens say what is simulated where it matters,
          on the documents and on the signer. */}
      {realLogin ? null : (
        <div className="border-primary-border text-foreground flex items-center justify-center gap-2 border-b bg-[linear-gradient(90deg,var(--primary-soft),color-mix(in_oklab,var(--info)_12%,var(--primary-soft)))] px-6 py-2 text-center text-[0.75rem]">
          <strong className="text-primary text-[0.6875rem] tracking-[0.04em] uppercase">Demo session</strong>
          <span className="text-muted-foreground">Simulated identities, signatures and ledger results</span>
        </div>
      )}

      <a
        className="bg-primary text-primary-foreground absolute top-0 -left-[9999px] z-[1100] rounded-br-md px-3.5 py-2 text-xs focus:left-0"
        href="#main"
        // Focus without the fragment, which would replace a docs link in the URL.
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>

      <div className="dx-shell flex min-h-0 min-w-0 flex-1 flex-col wide:flex-row">
        {signedIn || docs ? (
          <Sidebar
            items={session.current ? items : []}
            activeId={sectionOf(view)}
            onSelect={selectSection}
            docs={{ active: docs, onSelect: openDocs }}
            toolbar={notificationBell}
            account={(close) => (
              <AccountMenu
                session={session}
                signedIn={signedIn}
                onSignIn={
                  realLogin && !signedIn
                    ? () => {
                        close();
                        if (docs) leaveDocs();
                        else session.login?.();
                      }
                    : undefined
                }
                onResetDemo={
                  controls && signedIn
                    ? async () => {
                        if (!window.confirm('Clear every demo request, proposal and pool?')) return;
                        await controls.reset();
                        window.location.reload();
                      }
                    : undefined
                }
              />
            )}
            dark={dark}
            onToggleTheme={toggle}
          />
        ) : null}
        <div className="dx-workspace flex min-h-0 min-w-0 flex-1 flex-col wide:overflow-y-auto">
          <main
            className={
              docs
                ? 'dx-docs-main flex min-h-[40rem] flex-1 flex-col wide:min-h-0'
                : session.auth?.status === 'anonymous'
                  ? 'dx-welcome-main grid flex-1 place-items-center px-5 py-12'
                  : 'dx-main mx-auto w-full max-w-6xl flex-1 px-5 pt-8 pb-12 sm:px-8 sm:pt-12 sm:pb-16'
            }
            id="main"
            tabIndex={-1}
          >
            {/* Read-only and account-free, so no sign-in gate stands in front of it. */}
            {session.authActionError ? (
              <Banner variant="error" dismissible={false}>
                {session.authActionError.message}
              </Banner>
            ) : null}
            {docs ? (
              <Suspense fallback={<Loading label="Loading docs" />}>
                <DocsPage />
              </Suspense>
            ) : (
              // Keyed on the actor, so one trader's data never lands on another's screen.
              <AppBody
                key={`${session.current?.accountId ?? 'anonymous'}:${requestNoticeRevision}`}
                session={session}
                view={view}
                navigate={setView}
                onOpenDocs={openDocs}
                governance={governance}
              />
            )}
          </main>
        </div>
      </div>
      {session.current && signedIn ? (
        <NotificationToast
          onNavigate={navigateNotification}
          canNavigate={canNavigateNotification}
          triggerRef={notificationTrigger}
        />
      ) : null}
    </div>
  );
}

function AccountMenu({
  session,
  signedIn,
  onSignIn,
  onResetDemo,
}: {
  session: Session;
  signedIn: boolean;
  onSignIn: (() => void) | undefined;
  onResetDemo: (() => void) | undefined;
}) {
  // A real session shows who is signed in. Only the demo can act as someone else.
  const choosable = session.switchTo && session.identities && session.identities.length > 0;

  return (
    <>
      {choosable ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          <SelectControl
            label="Demo identity"
            hideLabel
            controlClassName="h-8 text-xs"
            value={session.current?.accountId ?? ''}
            onValueChange={(next) => session.switchTo?.(next)}
            options={session.identities!.map((identity) => ({
              value: identity.accountId,
              label: `${identity.displayName} · ${roleLabels[identity.role]}`,
            }))}
          />
        </div>
      ) : session.current ? (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-xs font-medium">
            {/* The venue's own name for the caller, not a token claim. */}
            {session.current.displayName}
          </span>
          <span className="text-muted-foreground text-xs">{roleLabels[session.current.role]}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {session.logout && signedIn ? (
          <Button size="sm" variant="secondary" onClick={session.logout} disabled={session.authActionPending}>
            Sign out
          </Button>
        ) : null}
        {onSignIn ? (
          <Button size="sm" variant="secondary" onClick={onSignIn} disabled={session.authActionPending}>
            Sign in
          </Button>
        ) : null}
        {onResetDemo ? (
          <Button size="sm" variant="ghost" onClick={onResetDemo}>
            Reset demo data
          </Button>
        ) : null}
      </div>
    </>
  );
}

function AppBody({
  session,
  view,
  navigate,
  onOpenDocs,
  governance,
}: {
  session: Session;
  view: View;
  navigate: (next: View) => void;
  onOpenDocs: () => void;
  governance: AsyncResult<GovernanceStatus>;
}) {
  const auth = session.auth;

  if (auth?.status === 'failed') {
    return (
      <Card padded>
        <EmptyState
          icon="!"
          title="Cannot reach the identity provider"
          description={auth.error?.message ?? 'Check your connection, then try again.'}
          action={
            <Button onClick={session.login} disabled={session.authActionPending}>
              Try again
            </Button>
          }
        />
      </Card>
    );
  }

  if (auth?.status === 'anonymous') {
    return (
      <section className="w-[min(100%,27rem)] animate-fade-in text-center" aria-labelledby="welcome-title">
        <header className="mb-8 grid justify-items-center gap-3">
          <div className="border-primary-border mb-3 grid size-28 place-items-center rounded-[2rem] border bg-[linear-gradient(145deg,var(--card),var(--primary-soft))] shadow-[0_12px_44px_color-mix(in_oklab,var(--primary)_14%,transparent)] [&_img]:size-20">
            <Mark />
          </div>
          <h1 id="welcome-title" className="text-[clamp(2.25rem,7vw,2.75rem)] tracking-[-0.045em]">
            Canton DEX
          </h1>
        </header>
        <div className="bg-card rounded-3xl border p-[clamp(1.5rem,5vw,2.25rem)] shadow-float">
          <h2 className="mb-2.5 text-xl">Sign in to continue</h2>
          <p className="text-muted-foreground text-sm leading-[1.65]">
            Access your account, pools, swaps and liquidity.
          </p>
          <div className="mt-7 grid gap-3">
            <Button className="w-full" onClick={session.login} disabled={session.authActionPending}>
              Sign in <span aria-hidden="true">→</span>
            </Button>
            <Button
              className="w-full"
              variant="secondary"
              onClick={session.register}
              disabled={session.authActionPending}
            >
              Create an account
            </Button>
          </div>
        </div>
        <p className="text-muted-foreground mt-7 text-[0.75rem] tracking-[0.025em]">Built on Canton Network</p>
        <TextLink className="text-muted-foreground mt-3 text-[0.75rem]" onClick={onOpenDocs}>
          Developer docs
        </TextLink>
      </section>
    );
  }

  if (session.profileError && !session.current && !session.loading) {
    return (
      <Card padded>
        <EmptyState
          icon="!"
          title="Could not load your account"
          description={session.profileError.message}
          action={
            session.retryProfile ? (
              <Button variant="secondary" onClick={session.retryProfile}>
                Try again
              </Button>
            ) : null
          }
        />
      </Card>
    );
  }

  if (session.loading || !session.current) return <Loading label="Starting" />;

  return (
    <>
      {session.profileError ? (
        <Banner variant="warning" dismissible={false}>
          {session.profileError.message}
          <Button variant="ghost" onClick={session.retryProfile}>
            Retry account refresh
          </Button>
        </Banner>
      ) : null}
      <ViewContent view={view} navigate={navigate} governance={governance} />
    </>
  );
}

function ViewContent({
  view,
  navigate,
  governance,
}: {
  view: View;
  navigate: (next: View) => void;
  governance: AsyncResult<GovernanceStatus>;
}): ReactElement {
  const demo = useDemoApi();
  const goTrader = (target: NextStepTarget, poolId?: string) =>
    navigate(
      target === 'swap'
        ? { name: 'trader-swap', poolId }
        : target === 'pools'
          ? { name: 'trader-pools' }
          : { name: 'trader-onboarding' },
    );

  switch (view.name) {
    case 'new-pool-proposals':
      return <NewPoolProposals />;
    case 'trader-dashboard':
      return (
        <TraderDashboard
          onGo={goTrader}
          onOpenActivity={(item) =>
            navigate(
              item.type === 'swap'
                ? {
                    name: 'trader-liquidity',
                    poolId: item.request.poolId,
                    requests: true,
                    requestId: item.request.swapId,
                    activity: 'swaps',
                  }
                : {
                    name: 'trader-liquidity',
                    poolId: item.request.terms.poolId,
                    requests: true,
                    requestId: item.request.requestId,
                    activity: item.type === 'deposit' ? 'deposits' : 'withdrawals',
                  },
            )
          }
        />
      );
    case 'trader-key-index':
      return <KeyIndexPage />;
    case 'trader-pools':
      return (
        <TraderPools
          initialSearch={view.search}
          initialYours={view.yours}
          onFiltersChange={(filters) => navigate({ name: 'trader-pools', ...filters })}
          onOpenPool={(poolId, filters) => navigate({ name: 'trader-pool', poolId, ...filters })}
          onGoToOnboarding={() => navigate({ name: 'trader-onboarding' })}
        />
      );
    case 'trader-pool':
      return (
        <TraderPoolPage
          key={view.poolId}
          poolId={view.poolId}
          onBack={() => navigate({ name: 'trader-pools', search: view.search, yours: view.yours })}
          onSwap={(poolId) => navigate({ name: 'trader-swap', poolId })}
          onLiquidity={demo ? undefined : (poolId) => navigate({ name: 'trader-liquidity', poolId, manage: true })}
          renderPoolMarket={
            demo ? undefined : (poolId, initialPrice) => <PoolMarket poolId={poolId} initialPrice={initialPrice} />
          }
          onGoToOnboarding={() => navigate({ name: 'trader-onboarding' })}
        />
      );
    case 'trader-onboarding':
      return <TraderOnboarding />;
    case FAUCET_SECTION:
      return <Faucet />;
    case 'trader-swap':
      // The demo runs its own simulated flow; the venue's is the real one.
      return demo ? (
        <SwapRequestFlow
          initialPoolId={view.poolId}
          restoreRequests={view.requests}
          onPoolId={(poolId) => navigate({ ...view, poolId })}
          onRequestsChange={(requests) => navigate({ ...view, requests })}
          onGoToOnboarding={() => navigate({ name: 'trader-onboarding' })}
        />
      ) : (
        <SwapDesk
          onGoToPools={() => navigate({ name: 'trader-pools' })}
          initialPoolId={view.poolId}
          onPoolId={(poolId) => navigate({ ...view, poolId })}
          onViewActivity={(requestId) =>
            navigate({ name: 'trader-liquidity', requests: true, activity: 'swaps', requestId })
          }
          onGoToOnboarding={() => navigate({ name: 'trader-onboarding' })}
        />
      );
    case 'trader-liquidity':
      return (
        <LiquidityDesk
          onExplorePools={() => navigate({ name: 'trader-pools' })}
          initialManage={view.manage}
          initialActivity={view.activity}
          onActivityChange={(activity, requestId) =>
            navigate({
              ...view,
              activity,
              requests: true,
              requestId,
              manage: false,
            })
          }
          onManageChange={(manage, poolId) =>
            navigate({
              ...view,
              manage,
              poolId,
              requests: false,
              requestId: undefined,
            })
          }
          renderMarket={(pool, changePool, busy, status) => (
            <PoolMarket
              poolId={pool.poolId}
              initialPrice={pool.settings.initialRatio}
              title="Selected pool"
              status={status}
              actions={
                <Button variant="ghost" disabled={busy} onClick={changePool}>
                  Change pool
                </Button>
              }
            />
          )}
          initialPoolId={view.poolId}
          restoreRequests={view.requests}
          requestId={view.requestId}
          onPoolId={(poolId) => navigate({ ...view, poolId })}
          onRequestsChange={(requests) => navigate({ ...view, requests })}
          onGoToOnboarding={() => navigate({ name: 'trader-onboarding' })}
        />
      );
    case 'operator-onboardings':
      return (
        <OperatorOnboardingList onOpen={(onboardingId) => navigate({ name: 'operator-onboarding', onboardingId })} />
      );
    case 'operator-onboarding':
      return (
        <OperatorOnboardingDetail
          onboardingId={view.onboardingId}
          onBack={() => navigate({ name: 'operator-onboardings' })}
        />
      );
    case 'operator-pools':
      // The demo runs its own three-approval world; the venue's pools are real.
      return demo ? (
        <OperatorPools onOpenProposal={(proposalId) => navigate({ name: 'operator-proposal', proposalId })} />
      ) : (
        <VenuePools
          renderPoolMarket={(poolId, initialPrice) => <PoolMarket poolId={poolId} initialPrice={initialPrice} />}
        />
      );
    case 'operator-settlement':
      return (
        <OperatorSettlement
          poolId={view.poolId}
          onSelectPool={(poolId) => navigate({ name: 'operator-settlement', poolId })}
        />
      );
    case 'operator-access':
      return <OperatorAccess status={governance} />;
    case 'succession-invitation':
      return <SuccessionInvitation status={governance} />;
    case 'operator-home':
      return (
        <Card padded>
          <AsyncSection result={governance} label="Loading operator access" rows={2}>
            {() => (
              <EmptyState
                title="No active pool assignment"
                description="Succession invitations appear in Notifications."
              />
            )}
          </AsyncSection>
        </Card>
      );
    case 'operator-proposal':
      return <ProposalDetail proposalId={view.proposalId} onBack={() => navigate({ name: 'operator-pools' })} />;
    case 'active-pools':
      return <ActivePools status={governance} />;
  }
}
