import { LoadingButton as Button } from '@openzeppelin/ui-components';
import type { TaggedRequest } from '@canton-dex/client';
import { useDemoApi, useDexClient, useWallet } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAsync } from '../../app/useAsync';
import type { Onboarding } from '../../lib/api/types';
import { shortParty } from '../../lib/labels';
import { Mono } from '../../ui/Mono';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { hasPendingOnboardingOperation, isSettling } from '../onboarding/progress';
import { OnboardingJourney } from '../onboarding/OnboardingJourney';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { useWalletSigner } from '../wallet/signing';
import { Holdings } from './Holdings';
import { nextStep, type NextStepTarget } from './nextStep';
import { PoolAccess } from './PoolAccess';
import { SwapRequestsCard } from './SwapRequestsCard';
import './dashboard.css';

/**
 * The trader's first screen: where the onboarding stands, which pools the
 * ledger has opened to them, and what they hold.
 *
 * Nothing on it is priced or totalled. The venue reports no price for an
 * instrument, so a portfolio value would be this screen's invention.
 */
export function TraderDashboard({
  onGo,
  onOpenActivity,
}: {
  /** The pool is the one the trader picked, where they picked one. */
  onGo: (target: NextStepTarget, poolId?: string) => void;
  /** Opens one request where its own history lists it. */
  onOpenActivity: (item: TaggedRequest) => void;
}) {
  const client = useDexClient();
  const demo = useDemoApi();
  const wallet = useWallet();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: isSettling,
    intervalMs: (onboarding) => pollingInterval(hasPendingOnboardingOperation(onboarding)),
  });
  const catalogue = usePoolCatalogue();

  const access = usePoolAccess();
  const granted = grantedPoolIds(access.data);
  const party = onboarding.data?.party?.partyId;
  const signer = useWalletSigner(wallet, onboarding.data?.party ?? null);

  return (
    <div className="flex flex-col gap-6 fade-in">
      <PageHeader
        title={demo ? 'Portfolio' : 'Account overview'}
        description={
          party ? (
            <>
              Trading as <Mono>{shortParty(party)}</Mono>
            </>
          ) : undefined
        }
      />

      {onboarding.error && onboarding.data !== undefined ? (
        <RefreshFailure error={onboarding.error} onRetry={onboarding.reload} />
      ) : null}

      {onboarding.error && onboarding.data === undefined ? (
        <Card>
          <ErrorState error={onboarding.error} onRetry={onboarding.reload} />
        </Card>
      ) : (
        <StatusStrip onboarding={onboarding.data} loading={onboarding.loading} onGo={onGo} />
      )}

      <div className="account-grid">
        {demo ? (
          <SwapRequestsCard demo={demo} />
        ) : (
          <Holdings signer={signer} openPoolIds={accessiblePoolIds(access)} onOpenActivity={onOpenActivity} />
        )}
        <Card>
          <CardHeader
            title="Pool access"
            actions={granted.length > 0 ? <StatusBadge tone="neutral" label={String(granted.length)} /> : null}
          />
          {access.error ? <ErrorState error={access.error} onRetry={access.reload} /> : null}
          <AsyncSection
            result={catalogue}
            label="Loading the pool catalogue"
            rows={2}
            empty={<EmptyState title="No pools yet" />}
          >
            {(pools) =>
              access.data === undefined ? (
                access.error ? null : (
                  <Loading label="Checking pool access" />
                )
              ) : granted.length === 0 ? (
                <EmptyState
                  title="No pool access yet"
                  description="Request access to a pool to start trading."
                  action={
                    <Button variant="secondary" size="sm" onClick={() => onGo('pools')}>
                      Browse pools
                    </Button>
                  }
                />
              ) : (
                <PoolAccess
                  pools={pools.filter((pool) => granted.includes(pool.poolId))}
                  accessUnavailable={access.error !== undefined}
                  onTrade={(poolId) => onGo('swap', poolId)}
                />
              )
            }
          </AsyncSection>
        </Card>
      </div>
    </div>
  );
}

/** The next action and the progress confirmed by the venue. */
function StatusStrip({
  onboarding,
  loading,
  onGo,
}: {
  onboarding: Onboarding | null | undefined;
  loading: boolean;
  onGo: (target: NextStepTarget) => void;
}) {
  if (loading && onboarding === undefined) {
    return (
      <div className="bg-muted animate-pulse rounded-sm" style={{ height: '5rem', borderRadius: 'var(--radius-lg)' }} />
    );
  }

  const step = nextStep(onboarding ?? null);
  if (!step && onboarding?.status !== 'COMPLETED') return null;
  return (
    <div className="account-next-step">
      <div className="account-next-heading">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <p className="account-next-title">{step?.headline ?? 'Onboarding complete'}</p>
          {step?.detail ? <p className="text-muted-foreground text-sm">{step.detail}</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {step?.action ? (
            <Button variant={step.primary ? 'default' : 'secondary'} onClick={() => onGo(step.action!.target)}>
              {step.action.label}
            </Button>
          ) : null}
        </div>
      </div>
      <OnboardingJourney onboarding={onboarding ?? null} />
    </div>
  );
}
