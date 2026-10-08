import {
  Banner,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@openzeppelin/ui-components';
import { ArrowUpRight, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { useAsync, useChange } from '../../app/useAsync';
import { useRequestLocation } from '../../app/useRequestLocation';
import { Card } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { eligiblePools } from '../swap/terms';
import { SwapHistory } from '../swap/SwapActivity';
import { Balances } from '../tokens/Balances';
import { useWalletSigner } from '../wallet/signing';
import { SigningKey } from '../wallet/SigningKey';
import { DepositTicket } from './DepositTicket';
import { LiquidityHistory } from './LiquidityHistory';
import { Positions } from './Positions';
import { lifecycle } from './terms';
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
  onPoolId,
  onRequestsChange,
  initialActivity = 'swaps',
  onActivityChange,
}: {
  onGoToOnboarding: () => void;
  onExplorePools?: () => void;
  initialPoolId?: string;
  initialManage?: boolean;
  restoreRequests?: boolean;
  onPoolId?: (poolId: string) => void;
  onRequestsChange?: (requests: boolean) => void;
  initialActivity?: PortfolioActivity;
  onActivityChange?: (kind: PortfolioActivity) => void;
}) {
  const client = useDexClient();
  const wallet = useWallet();
  const [poolId, setPoolId] = useState(initialPoolId ?? '');
  const [manageOpen, setManageOpen] = useState(initialManage);
  const [mode, setMode] = useState('add');
  const [view, setView] = useState(restoreRequests ? 'activity' : 'positions');
  const [ticketBusy, setTicketBusy] = useState(false);
  const [activityKind, setActivityKind] = useState<PortfolioActivity>(initialActivity);
  const manageTrigger = useRef<HTMLButtonElement | null>(null);
  const addTrigger = useRef<HTMLButtonElement | null>(null);

  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client]);
  const positions = useAsync((signal) => client.lp.positions({ signal }), [client]);
  const deposits = useRequestHistory((query, signal) => client.lp.deposits(query, { signal }), [client]);
  const withdrawals = useRequestHistory((query, signal) => client.lp.withdrawals(query, { signal }), [client]);

  const party = onboarding.data?.party ?? null;
  const signer = useWalletSigner(wallet, party);
  const openPoolIds = accessiblePoolIds(access);
  const displayedPoolIds = grantedPoolIds(access.data);
  const open = eligiblePools(catalogue.data ?? [], displayedPoolIds);
  const selected = open.find((pool) => pool.poolId === poolId) ?? (poolId ? undefined : open[0]);
  const position = positions.data?.items.find((candidate) => candidate.poolId === (poolId || selected?.poolId));
  const pause = catalogue.data?.find((entry) => entry.poolId === (poolId || selected?.poolId));
  const pool = useAsync((signal) => client.pools.get(selected!.poolId, { signal }), [client, selected?.poolId], {
    enabled: manageOpen && mode === 'add' && selected !== undefined,
  });
  const history = useRequestLocation(
    restoreRequests,
    [onboarding, catalogue, access, balances, positions, deposits.activity, withdrawals.activity],
  );

  function refreshHoldings() {
    balances.reload();
    positions.reload();
    if (selected) pool.reload();
  }

  useChange(lifecycle(deposits.activity.data), refreshHoldings);
  useChange(lifecycle(withdrawals.activity.data), refreshHoldings);
  const held = balances.data?.balances ?? [];

  function choosePool(next: string) {
    setPoolId(next);
    onPoolId?.(next);
  }

  function chooseActivity(kind: string) {
    if (kind !== 'swaps' && kind !== 'deposits' && kind !== 'withdrawals') return;
    setActivityKind(kind);
    onActivityChange?.(kind);
  }

  function showActivity(kind: PortfolioActivity) {
    setManageOpen(false);
    setView('activity');
    onRequestsChange?.(true);
    chooseActivity(kind);
  }

  if (onboarding.loading && onboarding.data === undefined) return <Loading label="Loading your account" />;
  if (onboarding.error && onboarding.data === undefined)
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;

  const noAccess = (
    <Card padded>
      {access.error ? (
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

  return (
    <div className="liquidity-portfolio flex flex-col gap-7 fade-in">
      <PageHeader
        title="Your portfolio"
        actions={
          <div className="flex flex-wrap gap-2">
            {onExplorePools ? (
              <Button variant="outline" onClick={onExplorePools}>
                Explore pools <ArrowUpRight size={16} aria-hidden="true" />
              </Button>
            ) : null}
            {open.length > 0 ? (
              <Button
                ref={addTrigger}
                onClick={(event) => {
                  manageTrigger.current = event.currentTarget;
                  choosePool(selected?.poolId ?? open[0]!.poolId);
                  setMode('add');
                  setManageOpen(true);
                }}
              >
                <Plus size={16} aria-hidden="true" /> Add liquidity
              </Button>
            ) : null}
          </div>
        }
      />

      {wallet === null ? (
        <Banner variant="warning" size="compact" dismissible={false}>
          No wallet configured
        </Banner>
      ) : null}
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
        <TabsList aria-label="Portfolio view" className="mb-6">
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
              onExplorePools={onExplorePools}
              onManage={(current, trigger) => {
                manageTrigger.current = trigger;
                choosePool(current.poolId);
                setMode(openPoolIds.includes(current.poolId) ? 'add' : 'remove');
                setManageOpen(true);
              }}
            />
            {open.length === 0 ? noAccess : null}
          </div>
          <Balances balances={balances} />
        </TabsContent>
        <TabsContent value="activity" forceMount hidden={view !== 'activity'}>
          <div
            ref={history}
            role="region"
            aria-label="Request history"
            className="scroll-mt-24"
          >
            <Tabs value={activityKind} onValueChange={chooseActivity}>
              <TabsList aria-label="Request activity" className="mb-5">
                <TabsTrigger value="swaps">Swaps</TabsTrigger>
                <TabsTrigger value="deposits">Deposits</TabsTrigger>
                <TabsTrigger value="withdrawals">Withdrawals</TabsTrigger>
              </TabsList>
              <TabsContent value="swaps" forceMount hidden={activityKind !== 'swaps'}>
                <SwapHistory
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
                  submitRecovery={(requestId, input) => client.lp.submitDepositCancellation(requestId, input)}
                  onRecovered={() => {
                    deposits.activity.reload();
                    refreshHoldings();
                  }}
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
                  submitRecovery={(requestId, input) => client.lp.submitWithdrawalCancellation(requestId, input)}
                  onRecovered={() => {
                    withdrawals.activity.reload();
                    refreshHoldings();
                  }}
                />
              </TabsContent>
            </Tabs>
          </div>
        </TabsContent>
      </Tabs>

      <Dialog
        open={manageOpen}
        onOpenChange={(next) => {
          if (!ticketBusy) setManageOpen(next);
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="detail-dialog dx-flow-dialog liquidity-manage-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (manageTrigger.current?.isConnected ? manageTrigger.current : addTrigger.current)?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Manage position{position ? ` · ${position.poolName}` : ''}</DialogTitle>
          </DialogHeader>
          {catalogue.error && catalogue.data !== undefined ? (
            <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
          ) : null}
          {access.error && access.data !== undefined ? (
            <RefreshFailure error={access.error} onRetry={access.reload} />
          ) : null}
          <Tabs value={mode} onValueChange={setMode} className="flex-none">
            <TabsList aria-label="Liquidity action" className="mb-5 w-full shrink-0">
              <TabsTrigger value="add" disabled={ticketBusy} className="flex-1">
                Add liquidity
              </TabsTrigger>
              <TabsTrigger value="remove" disabled={ticketBusy} className="flex-1">
                Remove liquidity
              </TabsTrigger>
            </TabsList>
            <TabsContent value="add">
              {selected ? (
                <DepositTicket
                  key={selected.poolId}
                  pools={open}
                  accessUnavailable={access.error !== undefined}
                  pool={pool}
                  pause={selected}
                  poolId={selected.poolId}
                  onPoolId={choosePool}
                  balances={balances}
                  signer={signer}
                  unresolvedRequestId={deposits.recovering}
                  onBusyChange={setTicketBusy}
                  onViewActivity={() => showActivity('deposits')}
                  onDispatched={deposits.dispatched}
                  onSettled={refreshHoldings}
                  onSubmitted={() => {
                    deposits.activity.reload();
                    refreshHoldings();
                  }}
                />
              ) : open.length > 0 ? (
                <EmptyState title="Pool access is required." action={onExplorePools ? (
                  <Button variant="secondary" onClick={onExplorePools}>Explore pools</Button>
                ) : undefined} />
              ) : (
                noAccess
              )}
            </TabsContent>
            <TabsContent value="remove">
              {position ? (
                <WithdrawTicket
                  key={position.poolId}
                  position={position}
                  accessUnavailable={!openPoolIds.includes(position.poolId)}
                  pause={pause}
                  balances={held}
                  signer={signer}
                  unresolvedRequestId={withdrawals.recovering}
                  onBusyChange={setTicketBusy}
                  onViewActivity={() => showActivity('withdrawals')}
                  onDispatched={withdrawals.dispatched}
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
        </DialogContent>
      </Dialog>
      {wallet ? <SigningKey wallet={wallet} party={party} /> : null}
    </div>
  );
}
