import type { DexClient, Onboarding, PoolSummary } from '@canton-dex/client';
import {
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@openzeppelin/ui-components';
import { ArrowLeft, Pause, Play } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { ErrorBanner, useAction, type AsyncRead } from '../../app/async';
import { useTabFade } from '../../app/tabFade';
import { useOnboardings } from '../onboarding/useOnboardings';
import { CopyableId } from './CopyableId';
import { poolLoadErrorMessage, truncateMiddle } from './helpers';
import { PoolAccessTab } from './PoolAccessTab';
import { PoolActivityTab } from './PoolActivityTab';
import { PoolOverviewTab } from './PoolOverviewTab';
import { PoolStatusBadge } from './PoolStatusBadge';
import { PoolTechnicalDetailsTab } from './PoolTechnicalDetailsTab';
import { TokenPair } from './TokenPair';
import { usePermittedRead } from './usePermittedRead';

const poolTabs = ['Overview', 'Activity', 'Access', 'Technical details'] as const;
type PoolTab = (typeof poolTabs)[number];

/**
 * One of the operator's pools: its pair, pause and contract ID above the Overview, Activity, Access and Technical
 * details tabs. The page keeps its tab while the pools refresh. After a failed read of the pools, the page shows no pause
 * and no value from the pool state, and offers no pause or resume until a read succeeds.
 */
export function OperatorPoolPage({
  client,
  pool,
  pools,
  onboardings: sharedOnboardings,
  onBack,
}: {
  client: DexClient;
  /** Undefined once a successful read of the pools no longer lists the pool, or while the venue refuses the read. */
  pool: PoolSummary | undefined;
  pools: AsyncRead<PoolSummary[]>;
  onboardings: AsyncRead<Onboarding[]> | undefined;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<PoolTab>('Overview');
  const { panel, selectTab } = useTabFade(tab, setTab);
  // A refused read of the onboardings hides the trader names and IDs read before it.
  const onboardings = usePermittedRead(useOnboardings(client, sharedOnboardings));
  const heading = useRef<HTMLHeadingElement>(null);
  const unavailable = pools.error !== undefined;

  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <div className="operator-pool-page">
      <Button type="button" variant="link" className="pool-back-link" onClick={onBack}>
        <ArrowLeft aria-hidden="true" />
        All pools
      </Button>
      <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />
      {pool ? (
        <>
          <PoolHeader
            client={client}
            pool={pool}
            unavailable={unavailable}
            reloadPools={pools.reload}
            headingRef={heading}
          />
          <Tabs
            value={tab}
            onValueChange={(value) => {
              selectTab(poolTabs.find((name) => name === value) ?? 'Overview');
            }}
            className="pool-detail-tabs"
          >
            <TabsList aria-label="Pool details" className="pool-subtabs">
              {poolTabs.map((name) => (
                <TabsTrigger key={name} value={name} className="pool-subtab">
                  {name}
                </TabsTrigger>
              ))}
            </TabsList>
            <div ref={panel}>
              <TabsContent value="Overview" className="pool-tab-panel">
                <PoolOverviewTab pool={pool} unavailable={unavailable} />
              </TabsContent>
              {/* Only the open tab is mounted: the activity reads its history on entry and stops on exit. */}
              <TabsContent value="Activity" className="pool-tab-panel">
                <PoolActivityTab client={client} pool={pool} onboardings={onboardings} />
              </TabsContent>
              <TabsContent value="Access" className="pool-tab-panel">
                <PoolAccessTab poolId={pool.poolId} onboardings={onboardings} />
              </TabsContent>
              <TabsContent value="Technical details" className="pool-tab-panel">
                <PoolTechnicalDetailsTab pool={pool} />
              </TabsContent>
            </div>
          </Tabs>
        </>
      ) : (
        pools.data && (
          <Card className="pool-panel">
            <h1 ref={heading} tabIndex={-1} className="pool-gone-heading">
              Pool not found
            </h1>
            <p className="pool-muted">This pool is no longer among your delegated pools. Return to all pools.</p>
          </Card>
        )
      )}
    </div>
  );
}

/** The pool's pair, status and contract ID, with the pause or resume that the operator can start from any tab. */
function PoolHeader({
  client,
  pool,
  unavailable,
  reloadPools,
  headingRef,
}: {
  client: DexClient;
  pool: PoolSummary;
  unavailable: boolean;
  reloadPools: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
}) {
  const [confirmingPause, setConfirmingPause] = useState(false);
  // A pool paused elsewhere ends the confirmation, so a later resume does not reopen it.
  if (confirmingPause && pool.paused && !unavailable) setConfirmingPause(false);
  const changePause = useAction(async ({ poolId, paused }: PoolSummary) => {
    try {
      await (paused ? client.admin.resumePool(poolId) : client.admin.pausePool(poolId));
    } finally {
      // A pause that answers 503 is saved all the same.
      reloadPools();
    }
  });
  function cancelPause() {
    setConfirmingPause(false);
  }
  const action = pool.paused ? 'Resume' : 'Pause';

  return (
    <>
      <ErrorBanner error={changePause.error} title="Could not change the pause" />
      <header className="pool-detail-header">
        <span className="pool-detail-pair">
          <TokenPair baseSymbol={pool.baseSymbol} quoteSymbol={pool.quoteSymbol} />
        </span>
        <div className="pool-detail-title">
          <div className="pool-detail-name">
            <h1 ref={headingRef} tabIndex={-1}>
              {pool.name}
            </h1>
            <PoolStatusBadge paused={pool.paused} unavailable={unavailable} />
          </div>
          <p className="pool-detail-contract">
            <span>Contract ID</span>
            <CopyableId
              value={pool.poolId}
              shown={truncateMiddle(pool.poolId, { headLength: 8, tailLength: 6 })}
              label="contract ID"
            />
          </p>
        </div>
        <Button
          type="button"
          variant={pool.paused ? 'default' : 'outline'}
          className="pool-pause-button"
          disabled={changePause.pending || unavailable}
          aria-label={`${action} pool ${pool.name}`}
          onClick={() => {
            if (pool.paused) void changePause.perform(pool);
            else setConfirmingPause(true);
          }}
        >
          {pool.paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          {action} pool
        </Button>
      </header>
      {confirmingPause && !pool.paused && (
        <Dialog open onOpenChange={cancelPause}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Pause {pool.name}?</DialogTitle>
              <DialogDescription>
                New quotes, settlements and fund returns stop until you resume this pool. Existing requests stay queued.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={cancelPause}>
                Cancel
              </Button>
              <Button
                disabled={changePause.pending || unavailable}
                onClick={() => {
                  setConfirmingPause(false);
                  void changePause.perform(pool);
                }}
              >
                Confirm pause
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
