/**
 * Shows swaps for the trader's eligible pools.
 *
 * @remarks
 * App.tsx composes the trader workspace from this swap desk, TraderOnboarding for
 * access, LiquidityDesk for deposits and withdrawals, and Balances for holdings.
 *
 * @packageDocumentation
 */
import { Banner, Button } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { useAsync, useChange } from '../../app/useAsync';
import { useRequestLocation } from '../../app/useRequestLocation';
import type { SwapActivity as SwapActivityPage } from '../../lib/api/types';
import { Card } from '../../ui/Card';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { Disclosure } from '../../ui/Disclosure';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { Balances } from '../tokens/Balances';
import { useWalletSigner } from '../wallet/signing';
import { SigningKey } from '../wallet/SigningKey';
import { hasOutstanding, SwapActivity } from './SwapActivity';
import { SwapTicket } from './SwapTicket';
import { eligiblePools, lifecycle } from './terms';

/** How many requests one page of history holds. */
const PAGE_SIZE = 20;

/** True once this page of history carries the request, or there is none to wait for. */
function shows(page: SwapActivityPage | undefined, swapId: string | undefined): boolean {
  if (swapId === undefined) return true;
  return page?.items.some((swap) => swap.swapId === swapId) ?? false;
}

/**
 * The trader's swap screen.
 *
 * Everything on it comes from the venue: which pools are open follows from
 * confirmed pool access on the ledger, balances are read holdings, and every
 * request is one the trader's own wallet signed.
 */
export function SwapDesk({
  onGoToOnboarding,
  onGoToPools,
  initialPoolId,
  restoreRequests = false,
  onPoolId,
  onRequestsChange,
}: {
  onGoToOnboarding: () => void;
  onGoToPools?: () => void;
  /**
   * The pool the trader arrived for, from the dashboard. A pool the ledger
   * has not opened to them is ignored, exactly as an unknown one is.
   */
  initialPoolId?: string;
  restoreRequests?: boolean;
  onPoolId?: (poolId: string) => void;
  onRequestsChange?: (requests: boolean) => void;
}) {
  const client = useDexClient();
  const wallet = useWallet();
  const [poolId, setPoolId] = useState(initialPoolId ?? '');
  /**
   * The cursor that produced each page after the first.
   *
   * Funds stay reclaimable however old a request is, so history is paged
   * rather than cut off at a depth: every page has a cursor to the next.
   */
  const [trail, setTrail] = useState<readonly string[]>([]);
  /**
   * A request whose submission left but whose outcome never came back.
   *
   * It is read from the venue until it appears, because the signature is
   * already spent: signing again would be a second request, not a retry.
   */
  const [recovering, setRecovering] = useState<string>();
  const recoveringRef = useRef(recovering);
  recoveringRef.current = recovering;

  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client]);
  const cursor = trail.at(-1);
  const activity = useAsync(
    (signal) => client.swaps.activity({ limit: PAGE_SIZE, cursor }, { signal }),
    [client, cursor],
    {
      pollWhile: (page) => hasOutstanding(page) || !shows(page, recoveringRef.current),
    },
  );

  // The ledger moved this trader's funds whenever a request changed, so what
  // they hold is read again rather than assumed.
  useChange(lifecycle(activity.data), balances.reload);

  useEffect(() => {
    if (recovering !== undefined && shows(activity.data, recovering)) setRecovering(undefined);
  }, [activity.data, recovering]);

  const party = onboarding.data?.party ?? null;
  const signer = useWalletSigner(wallet, party);
  const openPoolIds = accessiblePoolIds(access);
  const open = eligiblePools(catalogue.data ?? [], grantedPoolIds(access.data));
  // A catalogue that no longer holds the chosen pool must not leave the
  // selection pointing at nothing.
  const selected = open.find((pool) => pool.poolId === poolId) ?? open[0];

  const pool = useAsync((signal) => client.pools.get(selected!.poolId, { signal }), [client, selected?.poolId], {
    enabled: selected !== undefined,
  });
  const history = useRequestLocation(
    restoreRequests,
    [onboarding, catalogue, access, balances, activity, ...(selected ? [pool] : [])],
    onRequestsChange,
  );

  if (onboarding.loading && onboarding.data === undefined) {
    return <Loading label="Loading your account" />;
  }
  if (onboarding.error && onboarding.data === undefined) {
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;
  }

  return (
    <div className="dx-swap-desk fade-in">
      <PageHeader title="Swap" />

      {wallet === null ? (
        <Banner variant="warning" size="compact" dismissible={false}>
          No wallet configured
        </Banner>
      ) : null}

      {catalogue.error && catalogue.data !== undefined ? (
        <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
      ) : null}

      {access.error && access.data !== undefined ? (
        <RefreshFailure error={access.error} onRetry={access.reload} />
      ) : null}

      <div className="dx-swap-center">
        {selected ? (
          <SwapTicket
            key={selected.poolId}
            pools={open}
            accessUnavailable={access.error !== undefined}
            pool={pool}
            pause={selected}
            poolId={selected.poolId}
            onPoolId={(next) => {
              setPoolId(next);
              onPoolId?.(next);
            }}
            balances={balances}
            signer={signer}
            unresolvedSwapId={recovering}
            swaps={activity.data?.items}
            onDispatched={(swapId) => {
              // The request is now the venue's to report on. It is the newest
              // one, so the history goes back to its first page to find it.
              setRecovering(swapId);
              setTrail([]);
              activity.reload();
            }}
            onSubmitted={() => {
              activity.reload();
              balances.reload();
            }}
            onViewActivity={() => {
              onRequestsChange?.(true);
              history.current?.scrollIntoView({
                behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
                block: 'start',
              });
            }}
          />
        ) : (
          <Card>
            {access.error ? (
              <ErrorState error={access.error} onRetry={access.reload} />
            ) : access.data === undefined ? (
              <Loading label="Loading pool access" />
            ) : (
              <EmptyState
                title="No pools are open to you"
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onboarding.data?.status === 'COMPLETED' && onGoToPools ? onGoToPools : onGoToOnboarding}
                  >
                    {onboarding.data?.status === 'COMPLETED' && onGoToPools ? 'Explore pools' : 'Go to onboarding'}
                  </Button>
                }
              />
            )}
          </Card>
        )}
        <Disclosure summary="Wallet balances">
          <Balances balances={balances} />
        </Disclosure>
      </div>

      <div ref={history} className="scroll-mt-20" onFocusCapture={() => onRequestsChange?.(true)}>
        <SwapActivity
          activity={activity}
          balances={balances.data?.balances ?? []}
          signer={signer}
          openPoolIds={openPoolIds}
          recovering={recovering}
          olderCursor={activity.data?.nextCursor ?? undefined}
          canShowNewer={trail.length > 0}
          onShowOlder={(next) => setTrail((seen) => [...seen, next])}
          onShowNewer={() => setTrail((seen) => seen.slice(0, -1))}
          onReclaimed={() => {
            activity.reload();
            balances.reload();
          }}
        />
      </div>

      {wallet ? (
        <Disclosure summary="Signing key">
          <SigningKey wallet={wallet} party={party} />
        </Disclosure>
      ) : null}
    </div>
  );
}
