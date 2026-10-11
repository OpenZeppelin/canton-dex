import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { ArrowLeft, ArrowUpRight, ChevronRight, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { useAsync, useChange } from '../../app/useAsync';
import { useRequestLocation } from '../../app/useRequestLocation';
import type { LpPosition, PoolDetail } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { formatFeeBps } from '../../lib/labels';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { FlowSteps } from '../../ui/FlowSteps';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { PoolStatus, usePoolCatalogue } from '../pools/PoolStatus';
import { eligiblePools, instrumentLabel } from '../swap/terms';
import { SwapHistory } from '../swap/SwapActivity';
import { Balances } from '../tokens/Balances';
import { useWalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { DepositTicket } from './DepositTicket';
import { LiquidityHistory } from './LiquidityHistory';
import { PoolChooser } from './PoolChooser';
import { Positions } from './Positions';
import { lifecycle, sharePercent } from './terms';
import { useRequestHistory } from './useRequestHistory';
import { WithdrawTicket } from './WithdrawTicket';
import './liquidity.css';

export type PortfolioActivity = 'swaps' | 'deposits' | 'withdrawals';

/** Positions and activity stay readable without current pool access. */
export function LiquidityDesk({
  onGoToOnboarding,
  onExplorePools,
  initialPoolId,
  initialManage = false,
  restoreRequests = false,
  requestId,
  onPoolId,
  onRequestsChange,
  initialActivity = 'swaps',
  onActivityChange,
  onManageChange,
  renderMarket,
}: {
  onGoToOnboarding: () => void;
  onExplorePools?: () => void;
  initialPoolId?: string;
  initialManage?: boolean;
  restoreRequests?: boolean;
  requestId?: string;
  onPoolId?: (poolId: string) => void;
  onRequestsChange?: (requests: boolean) => void;
  initialActivity?: PortfolioActivity;
  onActivityChange?: (kind: PortfolioActivity, requestId?: string) => void;
  onManageChange?: (manage: boolean, poolId?: string) => void;
  renderMarket?: (pool: PoolDetail, onChangePool: () => void, busy: boolean, status: ReactNode) => ReactNode;
}) {
  const client = useDexClient();
  const wallet = useWallet();
  const [poolId, setPoolId] = useState(initialPoolId ?? '');
  const [manageOpen, setManageOpen] = useState(initialManage);
  const [choosingPool, setChoosingPool] = useState(initialManage && !initialPoolId);
  const [mode, setMode] = useState('add');
  const [view, setView] = useState(restoreRequests || requestId ? 'activity' : 'positions');
  const [addBusy, setAddBusy] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const ticketBusy = addBusy || removeBusy;
  const [activityKind, setActivityKind] = useState<PortfolioActivity>(initialActivity);
  const [focusedRequestId, setFocusedRequestId] = useState(requestId);
  const [addStage, setAddStage] = useState<'amount' | 'review' | 'receipt'>('amount');
  const [removeStage, setRemoveStage] = useState<'amount' | 'review' | 'receipt'>('amount');
  const ticketStage = mode === 'add' ? addStage : removeStage;
  useEffect(() => setFocusedRequestId(requestId), [requestId]);
  useEffect(() => {
    if (restoreRequests && !initialManage) {
      setManageOpen(false);
      setView('activity');
      setActivityKind(initialActivity);
    }
  }, [restoreRequests, initialManage, initialActivity]);

  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client], {
    pollWhile: () => true,
    intervalMs: 10_000,
  });
  const positions = useAsync((signal) => client.lp.positions({ signal }), [client], {
    pollWhile: () => true,
    intervalMs: 10_000,
  });
  const deposits = useRequestHistory(
    (query, signal) => client.lp.deposits(query, { signal }),
    [client],
    {
      requestId: !manageOpen && view === 'activity' && activityKind === 'deposits' ? focusedRequestId : undefined,
      get: (id, signal) => client.lp.getDeposit(id, { signal }),
    },
    (id, input) => client.lp.submitDepositCancellation(id, input),
  );
  const withdrawals = useRequestHistory(
    (query, signal) => client.lp.withdrawals(query, { signal }),
    [client],
    {
      requestId: !manageOpen && view === 'activity' && activityKind === 'withdrawals' ? focusedRequestId : undefined,
      get: (id, signal) => client.lp.getWithdrawal(id, { signal }),
    },
    (id, input) => client.lp.submitWithdrawalCancellation(id, input),
  );

  const party = onboarding.data?.party ?? null;
  const signer = useWalletSigner(wallet, party);
  const openPoolIds = accessiblePoolIds(access);
  const displayedPoolIds = grantedPoolIds(access.data);
  const open = eligiblePools(catalogue.data ?? [], displayedPoolIds);
  const selected = open.find((pool) => pool.poolId === poolId);
  const currentPosition = positions.data?.items.find((candidate) => candidate.poolId === (poolId || selected?.poolId));
  const managedPosition = useRef<LpPosition | undefined>(undefined);
  if (currentPosition) managedPosition.current = currentPosition;
  // A completed full withdrawal removes the position; keep its ticket mounted with no spendable LP.
  const position =
    currentPosition ??
    (managedPosition.current?.poolId === poolId && positions.data
      ? {
          ...managedPosition.current,
          availableLp: '0',
          allocatedLp: '0',
          totalLp: '0',
          share: '0',
          baseValue: '0',
          quoteValue: '0',
        }
      : undefined);
  const pause = catalogue.data?.find((entry) => entry.poolId === (poolId || selected?.poolId));
  const poolStatus = pause ? <PoolStatus pause={pause} noun={mode === 'add' ? 'deposits' : 'withdrawals'} /> : null;
  const pool = useAsync((signal) => client.pools.get(poolId, { signal }), [client, poolId], {
    enabled: manageOpen && !choosingPool && poolId !== '',
    pollWhile: () => true,
    intervalMs: 10_000,
  });
  const history = useRequestLocation(restoreRequests, [
    onboarding,
    catalogue,
    access,
    balances,
    positions,
    deposits.activity,
    withdrawals.activity,
  ]);

  function refreshHoldings() {
    balances.reload();
    positions.reload();
    if (selected) pool.reload();
  }

  useChange(lifecycle(deposits.activity.data), refreshHoldings);
  useChange(lifecycle(withdrawals.activity.data), refreshHoldings);
  useChange(
    deposits.selected?.data && `${deposits.selected.data.requestId}:${deposits.selected.data.status}`,
    refreshHoldings,
  );
  useChange(
    withdrawals.selected?.data && `${withdrawals.selected.data.requestId}:${withdrawals.selected.data.status}`,
    refreshHoldings,
  );
  const held = balances.data?.balances ?? [];

  function choosePool(next: string) {
    setPoolId(next);
    onPoolId?.(next);
  }

  function chooseActivity(kind: string) {
    if (kind !== 'swaps' && kind !== 'deposits' && kind !== 'withdrawals') return;
    setActivityKind(kind);
    setFocusedRequestId(undefined);
    onActivityChange?.(kind);
  }

  function showActivity(kind: PortfolioActivity, target?: string) {
    setManageOpen(false);
    setView('activity');
    setActivityKind(kind);
    setFocusedRequestId(target);
    if (onActivityChange) onActivityChange(kind, target);
    else onRequestsChange?.(true);
  }

  function createPosition() {
    setPoolId('');
    setMode('add');
    setChoosingPool(true);
    setAddStage('amount');
    setRemoveStage('amount');
    setManageOpen(true);
    onManageChange?.(true);
  }

  function backToPositions() {
    if (ticketBusy) return;
    setManageOpen(false);
    setView('positions');
    onManageChange?.(false, poolId || undefined);
  }

  function changePool() {
    if (ticketBusy) return;
    setMode('add');
    setChoosingPool(true);
  }

  if (onboarding.loading && onboarding.data === undefined) return <Loading label="Loading your account" />;
  if (onboarding.error && onboarding.data === undefined)
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;

  const noAccess = (
    <Card padded>
      {catalogue.data === undefined ? (
        catalogue.error ? (
          <ErrorState error={catalogue.error} onRetry={catalogue.reload} />
        ) : (
          <Loading label="Loading pools" />
        )
      ) : access.error ? (
        <ErrorState error={access.error} onRetry={access.reload} />
      ) : access.data === undefined ? (
        <Loading label="Loading pool access" />
      ) : (
        <EmptyState
          title="No pools are open to you"
          action={
            onboarding.data?.status === 'COMPLETED' ? (
              onExplorePools ? (
                <Button variant="secondary" onClick={onExplorePools}>
                  Explore pools
                </Button>
              ) : undefined
            ) : (
              <Button variant="secondary" onClick={onGoToOnboarding}>
                Go to onboarding
              </Button>
            )
          }
        />
      )}
    </Card>
  );

  if (manageOpen) {
    const base = pool.data ? instrumentLabel(held, pool.data.settings.baseInstrumentId) : '';
    const quote = pool.data ? instrumentLabel(held, pool.data.settings.quoteInstrumentId) : '';
    const depositTicket = selected ? (
      <DepositTicket
        key={selected.poolId}
        pools={open}
        showPoolSelector={false}
        showPoolDetails={!renderMarket}
        accessUnavailable={access.error !== undefined}
        pool={pool}
        pause={selected}
        poolId={selected.poolId}
        onPoolId={choosePool}
        balances={balances}
        signer={signer}
        unresolvedRequestId={deposits.recovering}
        requests={deposits.activity.data?.items}
        onBusyChange={setAddBusy}
        onStageChange={setAddStage}
        onViewActivity={(id) => showActivity('deposits', id)}
        onDispatched={deposits.dispatched}
        onSettled={refreshHoldings}
        onSubmitted={() => {
          deposits.activity.reload();
          refreshHoldings();
        }}
      />
    ) : (
      <EmptyState
        title="Pool access is required."
        action={
          <Button variant="secondary" onClick={() => setChoosingPool(true)}>
            Choose a pool
          </Button>
        }
      />
    );
    return (
      <div className="liquidity-portfolio liquidity-create-page flex flex-col gap-7 fade-in">
        <nav className="liquidity-breadcrumb" aria-label="Breadcrumb">
          <Button variant="ghost" size="sm" disabled={ticketBusy} onClick={backToPositions}>
            <ArrowLeft size={15} aria-hidden="true" /> Positions
          </Button>
          <ChevronRight size={14} aria-hidden="true" />
          <span aria-current="page">{choosingPool ? 'Create position' : 'Set your position'}</span>
        </nav>
        <PageHeader
          title={choosingPool ? 'Create position' : 'Set your position'}
          description={choosingPool ? 'Choose a pool, set your amounts, then review and sign.' : undefined}
          autoFocus
          focusKey={choosingPool ? 'choose-pool' : `manage-${poolId}`}
        />
        {catalogue.error && catalogue.data !== undefined ? (
          <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
        ) : null}
        {access.error && access.data !== undefined ? (
          <RefreshFailure error={access.error} onRetry={access.reload} />
        ) : null}
        <FlowSteps
          label={mode === 'add' ? 'Add liquidity progress' : 'Remove liquidity progress'}
          steps={['Choose pool', 'Amounts', 'Review & sign', 'Track']}
          stage={choosingPool ? 0 : ['amount', 'review', 'receipt'].indexOf(ticketStage) + 1}
        />
        {choosingPool ? (
          <PoolChooser
            catalogue={catalogue}
            access={access}
            onboardingComplete={onboarding.data?.status === 'COMPLETED'}
            onGoToOnboarding={onGoToOnboarding}
            onSelect={(next) => {
              choosePool(next);
              setChoosingPool(false);
              setAddStage('amount');
              setRemoveStage('amount');
            }}
          />
        ) : (
          <div className="liquidity-create-grid">
            <div className="liquidity-create-context">
              {renderMarket ? (
                pool.data ? (
                  renderMarket(pool.data, changePool, ticketBusy, poolStatus)
                ) : pool.error ? (
                  <ErrorState error={pool.error} onRetry={pool.reload} />
                ) : (
                  <Loading label="Loading the pool" />
                )
              ) : (
                <Card className="liquidity-pool-summary">
                  <CardHeader
                    title="Selected pool"
                    actions={
                      <Button variant="ghost" size="sm" disabled={ticketBusy} onClick={changePool}>
                        Change pool
                      </Button>
                    }
                  />
                  <div className="px-6 pb-6 flex flex-col gap-5">
                    {poolStatus}
                    <div className="liquidity-pool-summary-pair">
                      <strong>
                        {base && quote ? `${base} / ${quote}` : (pause?.name ?? position?.poolName ?? 'Loading pool…')}
                      </strong>
                    </div>
                    {pool.error && !pool.data ? <ErrorState error={pool.error} onRetry={pool.reload} /> : null}
                    {pool.error && pool.data ? <RefreshFailure error={pool.error} onRetry={pool.reload} /> : null}
                    {pool.data ? (
                      <DataList
                        variant="summary"
                        items={[
                          {
                            label: 'Pool fee',
                            value: formatFeeBps(pool.data.settings.feeBps),
                          },
                          {
                            label: `${base} reserve`,
                            value: `${formatExact(pool.data.settings.baseReserve)} ${base}`,
                          },
                          {
                            label: `${quote} reserve`,
                            value: `${formatExact(pool.data.settings.quoteReserve)} ${quote}`,
                          },
                        ]}
                      />
                    ) : pool.loading ? (
                      <Loading label="Loading the pool" />
                    ) : null}
                  </div>
                </Card>
              )}
            </div>
            <div className="liquidity-create-actions">
              {position ? (
                <Card className="liquidity-current-position">
                  <CardHeader title="Your position" description={`${sharePercent(position.share)} pool share`} />
                  <div className="px-6 pb-5">
                    <DataList
                      variant="summary"
                      items={[
                        { label: base || 'Base token', value: `${formatExact(position.baseValue)} ${base}` },
                        { label: quote || 'Quote token', value: `${formatExact(position.quoteValue)} ${quote}` },
                        { label: 'LP available', value: `${formatExact(position.availableLp)} LP` },
                        { label: 'LP in withdrawals', value: `${formatExact(position.allocatedLp)} LP` },
                      ]}
                    />
                  </div>
                </Card>
              ) : null}
              <Card className="liquidity-create-ticket">
                <Tabs value={mode} onValueChange={setMode}>
                  {position ? (
                    <TabsList aria-label="Liquidity action" className="mb-5 w-full">
                      <TabsTrigger value="add" disabled={ticketBusy} className="flex-1">
                        Add liquidity
                      </TabsTrigger>
                      <TabsTrigger value="remove" disabled={ticketBusy} className="flex-1">
                        Remove liquidity
                      </TabsTrigger>
                    </TabsList>
                  ) : null}
                  <TabsContent
                    value="add"
                    forceMount
                    hidden={mode !== 'add'}
                    role={position ? 'tabpanel' : 'region'}
                    aria-label="Add liquidity"
                    aria-labelledby=""
                  >
                    {depositTicket}
                  </TabsContent>
                  <TabsContent value="remove" forceMount hidden={mode !== 'remove'}>
                    {position ? (
                      <WithdrawTicket
                        key={position.poolId}
                        position={position}
                        accessUnavailable={!openPoolIds.includes(position.poolId)}
                        pause={pause}
                        balances={held}
                        signer={signer}
                        unresolvedRequestId={withdrawals.recovering}
                        requests={withdrawals.activity.data?.items}
                        onBusyChange={setRemoveBusy}
                        onStageChange={setRemoveStage}
                        onViewActivity={(id) => showActivity('withdrawals', id)}
                        onDispatched={withdrawals.dispatched}
                        onSettled={refreshHoldings}
                        onSubmitted={() => {
                          withdrawals.activity.reload();
                          refreshHoldings();
                        }}
                      />
                    ) : (
                      <EmptyState title="No LP position in this pool" />
                    )}
                  </TabsContent>
                </Tabs>
              </Card>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="liquidity-portfolio flex flex-col gap-7 fade-in">
      <PageHeader
        title="Positions"
        autoFocus
        focusKey="positions"
        actions={
          <div className="flex flex-wrap gap-2">
            {onExplorePools ? (
              <Button variant="outline" onClick={onExplorePools}>
                Explore pools <ArrowUpRight size={16} aria-hidden="true" />
              </Button>
            ) : null}
            <WalletAction aria-label="Connect wallet to create a position">
              <Button onClick={createPosition}>
                <Plus size={16} aria-hidden="true" /> Create position
              </Button>
            </WalletAction>
          </div>
        }
      />

      {catalogue.error && catalogue.data !== undefined && !manageOpen ? (
        <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
      ) : null}
      {access.error && access.data !== undefined && !manageOpen ? (
        <RefreshFailure error={access.error} onRetry={access.reload} />
      ) : null}

      <Tabs
        value={view}
        onValueChange={(next) => {
          setView(next);
          onRequestsChange?.(next === 'activity');
        }}
      >
        <TabsList aria-label="Positions view" className="mb-6">
          <TabsTrigger value="positions">Positions</TabsTrigger>
          <TabsTrigger value="activity">Activity</TabsTrigger>
        </TabsList>
        <TabsContent value="positions" className="liquidity-portfolio-grid">
          <div className="flex min-w-0 flex-col gap-5">
            <Positions
              positions={positions}
              balances={held}
              openPoolIds={openPoolIds}
              catalogue={catalogue.data ?? []}
              onCreatePosition={createPosition}
              onExplorePools={onExplorePools}
              onManage={(current) => {
                setPoolId(current.poolId);
                setMode(openPoolIds.includes(current.poolId) ? 'add' : 'remove');
                setChoosingPool(false);
                setAddStage('amount');
                setRemoveStage('amount');
                setManageOpen(true);
                onManageChange?.(true, current.poolId);
              }}
            />
            {open.length === 0 ? noAccess : null}
          </div>
          <Balances balances={balances} />
        </TabsContent>
        <TabsContent value="activity" forceMount hidden={view !== 'activity'}>
          <div ref={history} role="region" aria-label="Request history" className="scroll-mt-24">
            <Tabs value={activityKind} onValueChange={chooseActivity}>
              <TabsList aria-label="Request activity" className="mb-5">
                <TabsTrigger value="swaps">Swaps</TabsTrigger>
                <TabsTrigger value="deposits">Deposits</TabsTrigger>
                <TabsTrigger value="withdrawals">Withdrawals</TabsTrigger>
              </TabsList>
              <TabsContent value="swaps" forceMount hidden={activityKind !== 'swaps'}>
                <SwapHistory
                  requestId={view === 'activity' && activityKind === 'swaps' ? focusedRequestId : undefined}
                  balances={held}
                  signer={signer}
                  openPoolIds={openPoolIds}
                  onHoldingsChange={refreshHoldings}
                />
              </TabsContent>
              <TabsContent value="deposits">
                <LiquidityHistory
                  title="Your deposits"
                  history={deposits}
                  balances={held}
                  signer={signer}
                  openPoolIds={openPoolIds}
                  prepareRecovery={(requestId) => client.lp.prepareDepositCancellation(requestId)}
                  onRecovered={refreshHoldings}
                />
              </TabsContent>
              <TabsContent value="withdrawals">
                <LiquidityHistory
                  title="Your withdrawals"
                  history={withdrawals}
                  balances={held}
                  signer={signer}
                  openPoolIds={openPoolIds}
                  prepareRecovery={(requestId) => client.lp.prepareWithdrawalCancellation(requestId)}
                  onRecovered={refreshHoldings}
                />
              </TabsContent>
            </Tabs>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
