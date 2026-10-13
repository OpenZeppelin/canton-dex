import { Button } from '@openzeppelin/ui-components';
import { useId, useState, type ReactNode } from 'react';
import { useDemoApi, useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAsync } from '../../app/useAsync';
import { isZeroAmount } from '../../lib/decimal';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState, RefreshFailure } from '../../ui/States';
import { hasPendingOnboardingOperation, isSettling } from '../onboarding/progress';
import { PoolContracts, PoolReserves } from './PoolDetails';
import { PoolPauseStatus, usePoolCatalogue } from './PoolStatus';
import { AccessBadge, DemoPoolDetails, PoolActions } from './TraderPools';
import { usePoolAccess } from './usePoolAccess';
import './trader-pool-page.css';

export function TraderPoolPage({
  poolId,
  onBack,
  onSwap,
  onLiquidity,
  onGoToOnboarding,
  renderPoolMarket,
}: {
  poolId: string;
  onBack: () => void;
  onSwap: (poolId: string) => void;
  onLiquidity?: (poolId: string) => void;
  onGoToOnboarding: () => void;
  renderPoolMarket?: (poolId: string, initialPrice?: string) => ReactNode;
}) {
  const client = useDexClient();
  const demo = useDemoApi();
  const accessTitleId = useId();
  const [controlFocused, setControlFocused] = useState(false);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: isSettling,
    intervalMs: (data) => pollingInterval(hasPendingOnboardingOperation(data)),
  });
  const details = useAsync((signal) => client.pools.get(poolId, { signal }), [client, poolId], {
    enabled: !demo,
    pollWhile: () => true,
  });
  const pool = catalogue.data?.find((item) => item.poolId === poolId);
  const pause = (!details.error ? details.data : undefined) ?? (!catalogue.error ? pool : undefined);
  const status = access.data?.find((item) => item.poolId === poolId);
  const missing = catalogue.data !== undefined && !pool;
  const market = !demo && renderPoolMarket !== undefined;
  const catalogueLiquidity = !catalogue.error ? pool?.hasLiquidity : undefined;
  const empty =
    details.error && typeof catalogueLiquidity === 'boolean'
      ? !catalogueLiquidity
      : details.data
        ? isZeroAmount(details.data.settings.lpTokenSupply)
        : pool?.hasLiquidity === false;

  return (
    <div
      className="trader-pool-page fade-in"
      onFocusCapture={(event) => {
        if (event.target.tagName !== 'H1') setControlFocused(true);
      }}
    >
      <PageHeader
        title={pool?.name ?? details.data?.name ?? 'Pool'}
        autoFocus={!controlFocused && (pool !== undefined || details.data !== undefined || missing)}
        back={{ label: 'Pools', onClick: onBack }}
        focusKey={poolId}
        actions={pause ? <PoolPauseStatus pause={pause} /> : <StatusBadge label="Status unavailable" tone="warning" />}
      />
      {missing ? (
        <Card className="pool-page-missing" padded>
          {catalogue.error ? <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} /> : null}
          <EmptyState
            title="Pool no longer available"
            action={
              catalogue.error ? undefined : (
                <Button variant="secondary" size="sm" onClick={catalogue.reload}>
                  Try again
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          {market && details.error ? <RefreshFailure error={details.error} onRetry={details.reload} /> : null}
          <div className="pool-page-layout">
            <div className="pool-page-market">
              {market ? (
                renderPoolMarket(poolId, details.data?.settings.initialRatio)
              ) : (
                <Card>
                  <CardHeader title="Pool reserves" />
                  <div className="pool-page-reserves">
                    {demo ? (
                      <DemoPoolDetails poolId={poolId} />
                    ) : (
                      <AsyncSection result={details} label="Loading pool details" rows={3}>
                        {(detail) => (
                          <PoolReserves
                            base={detail.settings.baseInstrumentId.id}
                            quote={detail.settings.quoteInstrumentId.id}
                            baseReserve={detail.settings.baseReserve}
                            quoteReserve={detail.settings.quoteReserve}
                            feeBps={detail.settings.feeBps}
                            lpTokenSupply={detail.settings.lpTokenSupply}
                          />
                        )}
                      </AsyncSection>
                    )}
                  </div>
                </Card>
              )}
            </div>
            <aside className="pool-page-access" aria-labelledby={accessTitleId}>
              <Card>
                <CardHeader title="Pool access" titleId={accessTitleId} />
                <div className="pool-page-access-body">
                  <AsyncSection result={catalogue} label="Loading pool" rows={2}>
                    {() =>
                      pool ? (
                        <>
                          {!access.error ? (
                            status?.hasAccess ? (
                              <StatusBadge tone="success" label="Access approved" />
                            ) : (
                              <AccessBadge status={status} unavailable={false} checking={access.data === undefined} />
                            )
                          ) : null}
                          {access.error ? <RefreshFailure error={access.error} onRetry={access.reload} /> : null}
                          {!access.error || status?.hasAccess ? (
                            <PoolActions
                              pool={{ ...pool, ...(pause && { paused: pause.paused, pausedAt: pause.pausedAt }) }}
                              poolUnavailable={pause === undefined}
                              empty={empty}
                              access={access}
                              onboarding={onboarding}
                              onSwap={onSwap}
                              onLiquidity={onLiquidity}
                              onGoToOnboarding={onGoToOnboarding}
                            />
                          ) : null}
                        </>
                      ) : null
                    }
                  </AsyncSection>
                </div>
              </Card>
            </aside>
          </div>
          {!demo && details.data ? (
            <div className="pool-page-contracts">
              <PoolContracts pool={details.data} />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
