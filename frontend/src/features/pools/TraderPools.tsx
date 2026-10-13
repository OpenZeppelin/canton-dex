import { Button, Input, Label } from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { requireDemoApi, useDemoApi, useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAsync, type AsyncResult } from '../../app/useAsync';
import type { Onboarding, PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { pairSymbols, symbolOf } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState, RefreshFailure } from '../../ui/States';
import { TokenPair } from '../../ui/TokenLogo';
import { PoolMarketPreview } from '../market/PoolMarketPreview';
import { WalletAction } from '../wallet/WalletAction';
import { hasPendingOnboardingOperation, isSettling } from '../onboarding/progress';
import { PoolReserves } from './PoolDetails';
import { PoolPauseStatus, usePoolCatalogue } from './PoolStatus';
import { RequestPoolAccessButton } from './RequestPoolAccessButton';
import { usePoolAccess } from './usePoolAccess';
import './pools.css';

const NEEDS_LIQUIDITY = 'This pool needs liquidity before trading.';

export function AccessBadge({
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

interface PoolActionCallbacks {
  onSwap: (poolId: string) => void;
  onLiquidity?: (poolId: string) => void;
  onGoToOnboarding: () => void;
}

interface TraderPoolsProps {
  onGoToOnboarding: () => void;
  onOpenPool: (poolId: string, filters: { search: string; yours: boolean }) => void;
  initialSearch?: string;
  initialYours?: boolean;
  onFiltersChange?: (filters: { search: string; yours: boolean }) => void;
}

export function TraderPools({
  onGoToOnboarding,
  onOpenPool,
  initialSearch = '',
  initialYours = false,
  onFiltersChange,
}: TraderPoolsProps) {
  const client = useDexClient();
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: isSettling,
    intervalMs: (data) => pollingInterval(hasPendingOnboardingOperation(data)),
  });
  const [search, setSearch] = useState(initialSearch);
  const [yours, setYours] = useState(initialYours);
  const searchId = useId();
  const granted = (id: string) => access.data?.find((item) => item.poolId === id)?.hasAccess === true;
  const selectFilter = (nextYours: boolean) => {
    setYours(nextYours);
    onFiltersChange?.({ search, yours: nextYours });
  };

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
              onChange={(event) => {
                setSearch(event.target.value);
                onFiltersChange?.({ search: event.target.value, yours });
              }}
            />
          </div>
        }
      />
      <div className="pool-collection-toolbar">
        <div className="pool-segments" role="group" aria-label="Pool filter">
          <Button variant="ghost" size="sm" aria-pressed={!yours} onClick={() => selectFilter(false)}>
            All pools
          </Button>
          <Button variant="ghost" size="sm" aria-pressed={yours} onClick={() => selectFilter(true)}>
            Accessible pools
          </Button>
        </div>
        <span className="text-muted-foreground text-xs">
          {catalogue.data
            ? `${catalogue.data.length} ${catalogue.data.length === 1 ? 'pool' : 'pools'}`
            : 'Pool catalogue'}
        </span>
      </div>
      {access.error ? <RefreshFailure error={access.error} onRetry={access.reload} /> : null}
      {onboarding.error ? <RefreshFailure error={onboarding.error} onRetry={onboarding.reload} /> : null}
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
                  onView={() => onOpenPool(item.poolId, { search, yours })}
                />
              ))}
            </div>
          );
        }}
      </AsyncSection>
    </div>
  );
}

function onboardingComplete(onboarding: AsyncResult<Onboarding | null>): boolean {
  return !onboarding.error && onboarding.data?.status === 'COMPLETED' && onboarding.data.party?.confirmed === true;
}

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
  onView: () => void;
}) {
  const demo = useDemoApi();
  const status = access.data?.find((entry) => entry.poolId === pool.poolId);
  const unavailable = access.error !== undefined;
  const checking = access.data === undefined;
  const locked = !unavailable && !checking && status?.hasAccess !== true;
  const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
  const ready = onboardingComplete(onboarding);
  const needsOnboarding = !onboarding.error && onboarding.data !== undefined && !ready;
  return (
    <Card className="pool-catalogue-card" data-locked={locked || undefined}>
      <PoolMarketPreview
        poolId={pool.poolId}
        renderHeader={(summary) => (
          <>
            <div className="pool-card-heading">
              {summary ? (
                <TokenPair
                  tokens={[summary.baseInstrument, summary.quoteInstrument].map((instrument) => ({
                    symbol: instrument.id,
                    seed: `${instrument.admin}:${instrument.id}`,
                  }))}
                />
              ) : demo ? (
                <TokenPair tokens={pairSymbols(pool.name).map((symbol) => ({ symbol }))} />
              ) : (
                <span className="pool-token-placeholder" aria-hidden="true">
                  <span />
                  <span />
                </span>
              )}
              <PoolPauseStatus pause={pool} compact />
            </div>
            <h2>{pool.name}</h2>
          </>
        )}
      />
      <div className="pool-access-actions">
        <AccessBadge status={status} unavailable={unavailable} checking={checking} />
        {locked ? (
          needsOnboarding ? (
            <Button variant="secondary" className="pool-request-button" onClick={onGoToOnboarding}>
              Complete onboarding <span aria-hidden="true">→</span>
            </Button>
          ) : (
            <RequestPoolAccessButton
              pool={pool}
              variant="outline"
              className="pool-request-button"
              disabled={unavailable || checking || !ready}
              requested={awaiting}
              aria-label={`Request access to ${pool.name}`}
              onRequested={access.reload}
            />
          )
        ) : null}
      </div>
      <div className="pool-card-actions">
        <Button variant="ghost" className="pool-open-button" onClick={onView} aria-label={`View pool ${pool.name}`}>
          View pool <span aria-hidden="true">→</span>
        </Button>
      </div>
    </Card>
  );
}

export function DemoPoolDetails({ poolId }: { poolId: string }) {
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

export function PoolActions({
  pool,
  poolUnavailable = false,
  empty,
  access,
  onboarding,
  onSwap,
  onLiquidity,
  onGoToOnboarding,
}: PoolActionCallbacks & {
  pool: PoolSummary;
  poolUnavailable?: boolean;
  empty: boolean;
  access: AsyncResult<PoolAccessStatus[]>;
  onboarding: AsyncResult<Onboarding | null>;
}) {
  const emptyNoteId = useId();
  const status = access.data?.find((entry) => entry.poolId === pool.poolId);
  const checking = access.data === undefined;
  const accessUnavailable = access.error !== undefined;
  const canRequest = onboardingComplete(onboarding);
  const onboardingChecking = onboarding.data === undefined && !onboarding.error;
  const granted = status?.hasAccess === true;
  const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
  return (
    <div className="pool-context-actions">
      {onboarding.error && !granted ? <RefreshFailure error={onboarding.error} onRetry={onboarding.reload} /> : null}
      {pool.paused ? (
        <p className="pool-context-note" role="status">
          New swaps and liquidity requests are on hold. Your positions and history remain available.
        </p>
      ) : null}
      {empty ? (
        <p id={emptyNoteId} className="pool-context-note" role="status">
          {NEEDS_LIQUIDITY}
        </p>
      ) : null}
      {granted ? (
        <WalletAction aria-label={`Connect wallet to trade or create a position in ${pool.name}`}>
          <div className="pool-action-pair">
            <Button
              variant={empty ? 'outline' : 'default'}
              disabled={empty || pool.paused || poolUnavailable || accessUnavailable || checking}
              aria-describedby={empty ? emptyNoteId : undefined}
              onClick={() => onSwap(pool.poolId)}
            >
              Trade <span aria-hidden="true">→</span>
            </Button>
            {onLiquidity ? (
              <Button
                variant={empty ? 'default' : 'outline'}
                disabled={pool.paused || poolUnavailable || accessUnavailable || checking}
                onClick={() => onLiquidity(pool.poolId)}
              >
                Create position
              </Button>
            ) : null}
          </div>
        </WalletAction>
      ) : checking || accessUnavailable ? (
        <p className="pool-context-note" role="status">
          {accessUnavailable ? 'Pool access could not be checked.' : 'Checking pool access…'}
        </p>
      ) : awaiting ? (
        <p className="pool-context-note" role="status">
          {status?.request?.status === 'APPROVING' ? 'Confirming pool access…' : "Waiting for the operator's decision."}
        </p>
      ) : canRequest ? (
        <>
          {status?.request?.status === 'FAILED' ? (
            <p className="text-destructive text-sm">
              {status.request.error ?? 'Access approval failed. Request access again.'}
            </p>
          ) : null}
          <RequestPoolAccessButton
            pool={pool}
            disabled={accessUnavailable || checking || !canRequest || granted || awaiting}
            onRequested={access.reload}
          />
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
