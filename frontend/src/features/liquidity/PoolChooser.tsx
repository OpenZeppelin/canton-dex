import { Button } from '@openzeppelin/ui-components';
import { ArrowRight, Search } from 'lucide-react';
import { useState } from 'react';
import type { AsyncResult } from '../../app/useAsync';
import type { PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { Card, CardHeader } from '../../ui/Card';
import { TextControl } from '../../ui/Field';
import { AsyncSection, EmptyState, RefreshFailure } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { RequestPoolAccessButton } from '../pools/RequestPoolAccessButton';

export function PoolChooser({
  catalogue,
  access,
  onboardingComplete,
  onSelect,
  onGoToOnboarding,
}: {
  catalogue: AsyncResult<PoolSummary[]>;
  access: AsyncResult<PoolAccessStatus[]>;
  onboardingComplete: boolean;
  onSelect: (poolId: string) => void;
  onGoToOnboarding: () => void;
}) {
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  return (
    <Card className="liquidity-chooser">
      <CardHeader
        title="Choose a pool"
        description="Choose the pool for your liquidity. The next step shows its fee and reserves."
      />
      <div className="p-6">
        <div className="relative mb-5">
          <Search
            className="pointer-events-none absolute right-3 top-8 text-muted-foreground"
            size={16}
            aria-hidden="true"
          />
          <TextControl
            label="Search pools"
            placeholder="Search by pool name or ID"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        {access.error ? <RefreshFailure error={access.error} onRetry={access.reload} /> : null}
        <AsyncSection result={catalogue} label="Loading pools" rows={3}>
          {(pools) => {
            const matches = pools.filter((pool) => `${pool.name} ${pool.poolId}`.toLowerCase().includes(term));
            return matches.length === 0 ? (
              <EmptyState
                title={term ? 'No matching pools' : 'No pools available'}
                description={
                  term ? 'Try another pool name.' : 'Pools will appear here when they are available at the venue.'
                }
              />
            ) : (
              <div className="liquidity-chooser-list">
                {matches.map((pool) => (
                  <PoolChoice
                    key={pool.poolId}
                    pool={pool}
                    access={access}
                    onboardingComplete={onboardingComplete}
                    onSelect={() => onSelect(pool.poolId)}
                    onGoToOnboarding={onGoToOnboarding}
                  />
                ))}
              </div>
            );
          }}
        </AsyncSection>
      </div>
    </Card>
  );
}

function PoolChoice({
  pool,
  access,
  onboardingComplete,
  onSelect,
  onGoToOnboarding,
}: {
  pool: PoolSummary;
  access: AsyncResult<PoolAccessStatus[]>;
  onboardingComplete: boolean;
  onSelect: () => void;
  onGoToOnboarding: () => void;
}) {
  const status = access.data?.find((entry) => entry.poolId === pool.poolId);
  const unavailable = access.data === undefined || access.error !== undefined;
  const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
  const canRequest = !unavailable && !awaiting && onboardingComplete && status?.hasAccess !== true;
  return (
    <article className="liquidity-pool-choice">
      <div className="liquidity-pool-choice-heading">
        <h3>{pool.name}</h3>
        <PoolPauseStatus pause={pool} compact />
      </div>
      <div className="liquidity-pool-choice-actions">
        <p className="text-muted-foreground text-sm" role="status">
          {unavailable
            ? access.error
              ? 'Pool access could not be checked.'
              : 'Checking pool access…'
            : status?.hasAccess
              ? pool.paused
                ? 'New deposits are on hold.'
                : 'Your access is confirmed.'
              : awaiting
                ? status?.request?.status === 'APPROVING'
                  ? 'Confirming pool access…'
                  : "Waiting for the operator's decision."
                : 'Pool access is required.'}
        </p>
        {status?.hasAccess ? (
          <Button disabled={unavailable || pool.paused} onClick={onSelect} aria-label={`Choose pool · ${pool.name}`}>
            Choose pool <ArrowRight size={16} aria-hidden="true" />
          </Button>
        ) : !unavailable && !awaiting ? (
          onboardingComplete ? (
            <RequestPoolAccessButton
              pool={pool}
              variant="outline"
              disabled={!canRequest}
              requested={awaiting}
              aria-label={`Request access · ${pool.name}`}
              onRequested={access.reload}
            />
          ) : (
            <Button variant="outline" onClick={onGoToOnboarding}>
              Go to onboarding
            </Button>
          )
        ) : null}
      </div>
      {status?.request?.status === 'FAILED' ? (
        <p className="text-destructive text-sm">
          {status.request.error ?? 'Access approval failed. Request access again.'}
        </p>
      ) : null}
    </article>
  );
}
