import type { DexClient, Onboarding, PoolSummary } from '@canton-dex/client';
import { Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { Clipboard, Layers, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAsync, type AsyncRead } from '../../app/async';
import { useTabFade } from '../../app/tabFade';
import { WorkspaceNav, type WorkspaceTab } from '../../app/WorkspaceNav';
import { poolLoadErrorMessage, poolsLoadingMessage } from './helpers';
import { OperatorPoolPage } from './OperatorPoolPage';
import { PoolProposalReviews, PoolProposals } from './PoolProposals';
import { usePermittedRead } from './usePermittedRead';
import { VenuePoolCard, type PoolCardTarget } from './VenuePoolCard';
import './pools.css';

const createdPoolElementId = 'created-pool';

/**
 * The venue's pools and pool proposals. The operator sees its delegated pools under All pools and opens one for its
 * details and its pause, and proposes new pools under Pool proposals. The DVV sees its pools and the proposals that
 * wait for its decision in two tabs of the header bar at `navSlot`. The backend records a paused pool's requests but
 * settles none. After a failed read the pause is unknown, so no status shows and no pause is offered until a read
 * succeeds.
 */
export function VenuePools({
  client,
  role,
  onboardings,
  navSlot = null,
}: {
  client: DexClient;
  role: 'OPERATOR' | 'DVV';
  /** The operator workspace's read of the onboardings, for the access of each pool. */
  onboardings?: AsyncRead<Onboarding[]> | undefined;
  /** Where the DVV's tabs show. */
  navSlot?: HTMLElement | null;
}) {
  // Neither role sees a pool of a read that the venue refused, also after a later failure of another kind.
  const pools = usePermittedRead(useAsync((signal) => client.pools.listPools({ signal }), { pollWhile: () => true }));
  return role === 'OPERATOR' ? (
    <OperatorPools client={client} pools={pools} onboardings={onboardings} />
  ) : (
    <DvvPools client={client} pools={pools} navSlot={navSlot} />
  );
}

/** The pool cards of a read of the pools, with its failure, its progress or `empty` when it lists no pool. */
function PoolCatalogue({
  pools,
  empty,
  onOpen,
  getTarget,
}: {
  pools: AsyncRead<PoolSummary[]>;
  empty: string;
  /** Opens a pool. Without it the cards only show the pools. */
  onOpen?: (poolId: string) => void;
  getTarget?: (pool: PoolSummary) => PoolCardTarget | undefined;
}) {
  return (
    <>
      <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />
      {!pools.data && !pools.error && <p role="status">{poolsLoadingMessage}</p>}
      {!pools.error && pools.data?.length === 0 && <p>{empty}</p>}
      {pools.data && pools.data.length > 0 && (
        <div className="operator-pool-grid">
          {pools.data.map((pool) => (
            <VenuePoolCard
              key={pool.poolId}
              pool={pool}
              unavailable={pools.error !== undefined}
              onOpen={
                onOpen &&
                (() => {
                  onOpen(pool.poolId);
                })
              }
              target={getTarget?.(pool)}
            />
          ))}
        </div>
      )}
    </>
  );
}

const operatorViews = ['All pools', 'Pool proposals'] as const;
type OperatorView = (typeof operatorViews)[number];

/**
 * The operator's Pools section: All pools and Pool proposals, with New pool beside them, or the page of an open pool
 * without them. Both views stay mounted under an open pool and while hidden, so a pool proposal in progress keeps its
 * state.
 */
function OperatorPools({
  client,
  pools,
  onboardings,
}: {
  client: DexClient;
  pools: AsyncRead<PoolSummary[]>;
  onboardings: AsyncRead<Onboarding[]> | undefined;
}) {
  const [view, setView] = useState<OperatorView>('All pools');
  const { panel, selectTab } = useTabFade(view, setView);
  const [creating, setCreating] = useState(false);
  const [openPoolId, setOpenPoolId] = useState<string>();
  const catalogueHeading = useRef<HTMLHeadingElement>(null);
  const returnedFromPool = useRef(false);

  useEffect(() => {
    if (openPoolId || !returnedFromPool.current) return;
    returnedFromPool.current = false;
    catalogueHeading.current?.focus();
  }, [openPoolId]);

  function onNewPool() {
    setCreating(true);
    selectTab('Pool proposals');
  }

  return (
    <section className="venue-workspace operator-pools">
      {openPoolId && (
        <OperatorPoolPage
          key={openPoolId}
          client={client}
          // A pool that a successful read no longer lists is gone; a failed read keeps the last one shown.
          pool={pools.data?.find(({ poolId }) => poolId === openPoolId)}
          pools={pools}
          onboardings={onboardings}
          onBack={() => {
            returnedFromPool.current = true;
            setOpenPoolId(undefined);
          }}
        />
      )}
      <div className="flex flex-col gap-6" hidden={openPoolId !== undefined}>
        <h1 ref={catalogueHeading} tabIndex={-1} className="sr-only">
          Pools
        </h1>
        <Tabs
          value={view}
          onValueChange={(value) => {
            selectTab(operatorViews.find((name) => name === value) ?? 'All pools');
          }}
          className="pool-detail-tabs"
        >
          <div className="pool-view-bar">
            <TabsList aria-label="Pools" className="pool-subtabs">
              {operatorViews.map((name) => (
                <TabsTrigger key={name} value={name} className="pool-subtab">
                  {name}
                </TabsTrigger>
              ))}
            </TabsList>
            {!creating && (
              <Button className="pool-new-button" onClick={onNewPool}>
                <Plus aria-hidden="true" />
                New pool
              </Button>
            )}
          </div>
          <div ref={panel}>
            <TabsContent value="All pools" forceMount hidden={view !== 'All pools'} className="pool-tab-panel">
              <PoolCatalogue pools={pools} empty="No delegated pools." onOpen={setOpenPoolId} />
            </TabsContent>
            <TabsContent
              value="Pool proposals"
              forceMount
              hidden={view !== 'Pool proposals'}
              className="pool-tab-panel"
            >
              <PoolProposals
                admin={client.admin}
                pools={pools.data ?? []}
                active={view === 'Pool proposals' && openPoolId === undefined}
                creating={creating}
                onNewPoolClose={() => {
                  setCreating(false);
                }}
              />
            </TabsContent>
          </div>
        </Tabs>
      </div>
    </section>
  );
}

const dvvTabs = [
  { section: 'Pools', Icon: Layers, text: 'Pools' },
  { section: 'Pool proposals', Icon: Clipboard, text: 'Pool proposals' },
] as const satisfies readonly WorkspaceTab<string>[];
type DvvView = (typeof dvvTabs)[number]['section'];

/**
 * The DVV's Pools and Pool proposals tabs. Its pools show read only. Once the DVV accepts a proposal and the pools list
 * the new pool, a link opens Pools on the new pool's card. Both tabs stay mounted while hidden, so a decision in
 * progress keeps its state.
 */
function DvvPools({
  client,
  pools,
  navSlot,
}: {
  client: DexClient;
  pools: AsyncRead<PoolSummary[]>;
  navSlot: HTMLElement | null;
}) {
  const [view, setView] = useState<DvvView>('Pools');
  const { panel, selectTab } = useTabFade(view, setView);
  const [createdId, setCreatedId] = useState<string>();
  const [highlighted, setHighlighted] = useState(false);
  const viewingCreated = useRef(false);
  const created = !pools.error && pools.data?.find((pool) => pool.poolId === createdId);

  // Brings the new pool's card into view and focus once Pools shows, and marks it until the focus moves on.
  useEffect(() => {
    if (view !== 'Pools' || !viewingCreated.current) return;
    viewingCreated.current = false;
    const card = document.getElementById(createdPoolElementId);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.focus({ preventScroll: true });
    setHighlighted(true);
  }, [view]);

  function onCreated(poolId: string) {
    setCreatedId(poolId);
    setHighlighted(false);
    pools.reload();
  }

  function onViewCreated() {
    viewingCreated.current = true;
    selectTab('Pools');
  }

  return (
    <>
      <WorkspaceNav slot={navSlot} label="DVV" tabs={dvvTabs} current={view} onSelect={selectTab} />
      <div ref={panel} className="grid gap-6">
        <section className="venue-workspace" hidden={view !== 'Pools'}>
          <h1 className="sr-only">Pools</h1>
          <PoolCatalogue
            pools={pools}
            empty="No pools for this DVV."
            getTarget={(pool) =>
              pool === created
                ? {
                    id: createdPoolElementId,
                    highlighted,
                    onBlur: () => {
                      setHighlighted(false);
                    },
                  }
                : undefined
            }
          />
        </section>
        <section className="venue-workspace" hidden={view !== 'Pool proposals'}>
          <h1 className="sr-only">Pool proposals</h1>
          {created && (
            <p role="status">
              Pool created.{' '}
              <Button variant="link" type="button" className="h-auto p-0" onClick={onViewCreated}>
                View {created.name}
              </Button>
            </p>
          )}
          <PoolProposalReviews
            governance={client.governance}
            active={view === 'Pool proposals'}
            onCreated={onCreated}
          />
        </section>
      </div>
    </>
  );
}
