import {
  Banner,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  LoadingButton,
} from '@openzeppelin/ui-components';
import { useId, useRef, useState } from 'react';
import { requireDemoApi, useDemoApi, useDexClient } from '../../app/runtime';
import { useAction, useAsync, type AsyncResult } from '../../app/useAsync';
import type { Onboarding, PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { pairSymbols, symbolOf } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState, RefreshFailure } from '../../ui/States';
import { TokenPair } from '../../ui/TokenLogo';
import { isSettling } from '../onboarding/progress';
import { PoolDetails, PoolReserves } from './PoolDetails';
import { PoolPauseStatus, usePoolCatalogue } from './PoolStatus';
import { usePoolAccess } from './usePoolAccess';
import './pools.css';

function AccessBadge({
  status,
  unavailable,
  checking,
}: {
  status: PoolAccessStatus | undefined;
  unavailable: boolean;
  checking: boolean;
}) {
  if (unavailable) return <StatusBadge tone="warning" label="Access unavailable" />;
  if (checking) return <StatusBadge tone="progress" label="Checking access" />;
  if (status?.hasAccess) return null;
  if (status?.request?.status === 'APPROVING') return <StatusBadge tone="progress" label="Confirming access" />;
  if (status?.request?.status === 'PENDING') return <StatusBadge tone="progress" label="Access pending" />;
  if (status?.request?.status === 'REJECTED') return <StatusBadge tone="warning" label="Request rejected" />;
  return <StatusBadge tone="neutral" label="Access required" />;
}

interface TraderPoolsProps {
  onSwap: (poolId: string) => void;
  onLiquidity?: (poolId: string) => void;
  onGoToOnboarding: () => void;
}

export function TraderPools({ onSwap, onLiquidity, onGoToOnboarding }: TraderPoolsProps) {
  const client = useDexClient();
  const demo = useDemoApi();
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], { pollWhile: isSettling });
  const [search, setSearch] = useState('');
  const [yours, setYours] = useState(false);
  const [selected, setSelected] = useState<string>();
  const poolTrigger = useRef<HTMLButtonElement | null>(null);
  const searchId = useId();
  const pool = catalogue.data?.find((item) => item.poolId === selected);
  const granted = (id: string) => access.data?.find((item) => item.poolId === id)?.hasAccess === true;

  return (
    <div className="pools-page fade-in">
      <PageHeader
        title="Pools"
        actions={
          <div className="pool-search">
            <Label htmlFor={searchId} className="sr-only">
              Search pools
            </Label>
            <Input
              id={searchId}
              type="search"
              placeholder="Search pools"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        }
      />
      <div className="pool-collection-toolbar">
        <div className="pool-segments" role="group" aria-label="Pool filter">
          <Button variant="ghost" size="sm" aria-pressed={!yours} onClick={() => setYours(false)}>
            All pools
          </Button>
          <Button variant="ghost" size="sm" aria-pressed={yours} onClick={() => setYours(true)}>
            Your access
          </Button>
        </div>
        <span className="text-muted-foreground text-xs">
          {catalogue.data ? `${catalogue.data.length} pools` : 'Pool catalogue'}
        </span>
      </div>
      {access.error ? <RefreshFailure error={access.error} onRetry={access.reload} /> : null}
      <AsyncSection result={catalogue} label="Loading pools" rows={3} empty={<EmptyState title="No pools yet" />}>
        {(list) => {
          const needle = search.trim().toLowerCase();
          const shown = list.filter(
            (item) =>
              (!yours || granted(item.poolId)) &&
              (!needle || [item.name, item.poolId].some((value) => value.toLowerCase().includes(needle))),
          );
          return shown.length === 0 ? (
            <EmptyState title={yours ? 'No matching approved pools' : 'No matching pools'} />
          ) : (
            <div className="pool-catalogue-grid">
              {shown.map((item) => (
                <PoolCatalogueCard
                  key={item.poolId}
                  pool={item}
                  access={access}
                  onboarding={onboarding}
                  onGoToOnboarding={onGoToOnboarding}
                  onView={(trigger) => {
                    poolTrigger.current = trigger;
                    setSelected(item.poolId);
                  }}
                />
              ))}
            </div>
          );
        }}
      </AsyncSection>
      <Dialog
        open={pool !== undefined}
        onOpenChange={(open) => {
          if (!open) setSelected(undefined);
        }}
      >
        <DialogContent
          className="dx-flow-dialog pool-detail-dialog"
          onCloseAutoFocus={(event) => {
            if (poolTrigger.current?.isConnected) {
              event.preventDefault();
              poolTrigger.current.focus();
            }
          }}
        >
          {pool ? (
            <>
              <DialogHeader>
                <DialogTitle>{pool.name}</DialogTitle>
                <DialogDescription>Pool details and your access</DialogDescription>
              </DialogHeader>
              <div className="pool-detail-status">
                <PoolPauseStatus pause={pool} />
                <AccessBadge
                  status={access.data?.find((entry) => entry.poolId === pool.poolId)}
                  unavailable={access.error !== undefined}
                  checking={access.data === undefined}
                />
              </div>
              {demo ? <DemoPoolDetails poolId={pool.poolId} /> : <VenuePoolDetails poolId={pool.poolId} />}
              <PoolActions
                pool={pool}
                access={access}
                onboarding={onboarding}
                onSwap={onSwap}
                onLiquidity={onLiquidity}
                onGoToOnboarding={onGoToOnboarding}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function onboardingComplete(onboarding: AsyncResult<Onboarding | null>): boolean {
  return !onboarding.error && onboarding.data?.status === 'COMPLETED' && onboarding.data.party?.confirmed === true;
}

/** A pool without access stays visible but dimmed; hover or focus brings its request action forward. */
function PoolCatalogueCard({
  pool,
  access,
  onboarding,
  onGoToOnboarding,
  onView,
}: {
  pool: PoolSummary;
  access: AsyncResult<PoolAccessStatus[]>;
  onboarding: AsyncResult<Onboarding | null>;
  onGoToOnboarding: () => void;
  onView: (trigger: HTMLButtonElement) => void;
}) {
  const client = useDexClient();
  const request = useAction(() => client.pools.requestAccess(pool.poolId));
  const status = access.data?.find((entry) => entry.poolId === pool.poolId);
  const unavailable = access.error !== undefined;
  const checking = access.data === undefined;
  const locked = !unavailable && !checking && status?.hasAccess !== true;
  const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
  const ready = onboardingComplete(onboarding);
  const needsOnboarding = !onboarding.error && onboarding.data !== undefined && !ready;
  return (
    <Card className="pool-catalogue-card" data-locked={locked || undefined}>
      <div className="pool-card-heading">
        <TokenPair tokens={pairSymbols(pool.name).map((symbol) => ({ symbol }))} />
        <PoolPauseStatus pause={pool} compact />
      </div>
      <h2>{pool.name}</h2>
      <AccessBadge status={status} unavailable={unavailable} checking={checking} />
      {!locked ? (
        <Button
          variant="secondary"
          className="pool-open-button"
          onClick={(event) => onView(event.currentTarget)}
          aria-label={`View pool ${pool.name}`}
        >
          View pool <span aria-hidden="true">↗</span>
        </Button>
      ) : needsOnboarding ? (
        <Button variant="secondary" className="pool-open-button" onClick={onGoToOnboarding}>
          Complete onboarding <span aria-hidden="true">→</span>
        </Button>
      ) : (
        <LoadingButton
          className="pool-open-button"
          loading={request.pending}
          disabled={request.pending || awaiting || !ready}
          aria-label={`Request access to ${pool.name}`}
          onClick={async () => {
            if (await request.perform()) access.reload();
          }}
        >
          {awaiting ? 'Access requested' : 'Request access'} <span aria-hidden="true">→</span>
        </LoadingButton>
      )}
      {locked && request.error ? (
        <p className="pool-card-error text-destructive text-xs" role="alert">
          {request.error.message}
        </p>
      ) : null}
    </Card>
  );
}

function VenuePoolDetails({ poolId }: { poolId: string }) {
  const client = useDexClient();
  const details = useAsync((signal) => client.pools.get(poolId, { signal }), [client, poolId], {
    pollWhile: () => true,
  });
  return (
    <AsyncSection result={details} label="Loading pool details" rows={3}>
      {(pool) => <PoolDetails pool={pool} />}
    </AsyncSection>
  );
}

function DemoPoolDetails({ poolId }: { poolId: string }) {
  const demo = requireDemoApi();
  const pools = useAsync(() => demo.pools.list(), [demo]);
  const instruments = useAsync(() => demo.pools.listInstruments(), [demo]);
  const symbol = (instrumentId: string) => symbolOf(instruments.data ?? [], instrumentId);
  return (
    <>
      {instruments.error ? <RefreshFailure error={instruments.error} onRetry={instruments.reload} /> : null}
      <AsyncSection result={pools} label="Loading demo pool details" rows={3}>
        {(list) => {
          const pool = list.find((item) => item.poolId === poolId);
          return pool ? (
            <PoolReserves
              base={symbol(pool.baseInstrumentId)}
              quote={symbol(pool.quoteInstrumentId)}
              baseReserve={pool.baseReserve}
              quoteReserve={pool.quoteReserve}
              feeBps={String(pool.feeBps)}
              lpTokenSupply={pool.lpTokenSupply}
            />
          ) : (
            <EmptyState title="Pool no longer available" />
          );
        }}
      </AsyncSection>
    </>
  );
}

function PoolActions({
  pool,
  access,
  onboarding,
  onSwap,
  onLiquidity,
  onGoToOnboarding,
}: TraderPoolsProps & {
  pool: PoolSummary;
  access: AsyncResult<PoolAccessStatus[]>;
  onboarding: AsyncResult<Onboarding | null>;
}) {
  const client = useDexClient();
  const request = useAction(() => client.pools.requestAccess(pool.poolId));
  const status = access.data?.find((entry) => entry.poolId === pool.poolId);
  const checking = access.data === undefined;
  const accessUnavailable = access.error !== undefined;
  const canRequest = onboardingComplete(onboarding);
  const onboardingChecking = onboarding.data === undefined && !onboarding.error;
  const granted = status?.hasAccess === true;
  const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
  return (
    <div className="pool-context-actions">
      {request.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {request.error.message}
        </Banner>
      ) : null}
      {onboarding.error && !granted ? <RefreshFailure error={onboarding.error} onRetry={onboarding.reload} /> : null}
      {pool.paused ? (
        <p className="pool-context-note" role="status">
          New swaps and liquidity requests are on hold. Your positions and history remain available.
        </p>
      ) : null}
      {granted ? (
        <div className="pool-action-pair">
          <Button disabled={pool.paused || accessUnavailable || checking} onClick={() => onSwap(pool.poolId)}>
            Swap <span aria-hidden="true">→</span>
          </Button>
          {onLiquidity ? (
            <Button
              variant="outline"
              disabled={pool.paused || accessUnavailable || checking}
              onClick={() => onLiquidity(pool.poolId)}
            >
              Add liquidity
            </Button>
          ) : null}
        </div>
      ) : checking || accessUnavailable ? (
        <p className="pool-context-note" role="status">
          {accessUnavailable ? 'Pool access could not be checked.' : 'Checking pool access…'}
        </p>
      ) : awaiting ? (
        <p className="pool-context-note" role="status">
          {status?.request?.status === 'APPROVING' ? 'Confirming pool access…' : 'Waiting for the operator’s decision.'}
        </p>
      ) : canRequest ? (
        <>
          {status?.request?.status === 'FAILED' ? (
            <p className="text-destructive text-sm">
              {status.request.error ?? 'Access approval failed. Request access again.'}
            </p>
          ) : null}
          <LoadingButton
            loading={request.pending}
            disabled={request.pending}
            onClick={async () => {
              if (await request.perform()) access.reload();
            }}
          >
            Request access <span aria-hidden="true">→</span>
          </LoadingButton>
        </>
      ) : (
        <>
          <p className="pool-context-note">
            {onboardingChecking ? 'Checking onboarding…' : 'Onboarding is required to request access.'}
          </p>
          <Button variant="secondary" disabled={onboardingChecking} onClick={onGoToOnboarding}>
            Open onboarding <span aria-hidden="true">→</span>
          </Button>
        </>
      )}
    </div>
  );
}
