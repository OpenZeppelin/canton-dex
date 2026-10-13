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
import { pollingInterval } from '../../app/polling';
import { useAsync, useChange } from '../../app/useAsync';
import { TRADE_SECTION_LABEL } from '../../app/workspaceLocation';
import type { Swap, SwapActivity as SwapActivityPage } from '../../lib/api/types';
import { decimalText, parseDecimal } from '../../lib/decimal';
import { Card } from '../../ui/Card';
import { EmptyState, ErrorState, Loading, RefreshFailure, SkeletonRows } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { Disclosure } from '../../ui/Disclosure';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { Balances } from '../tokens/Balances';
import { useWalletSigner } from '../wallet/signing';
import { PendingSwaps } from './PendingSwaps';
import { hasOutstanding } from './SwapActivity';
import { SwapTicket, type SwapDraft } from './SwapTicket';
import { eligiblePools, hasPendingSwapOperation, lifecycle } from './terms';

/** Requests per page of the venue's activity feed. */
const PAGE_SIZE = 20;

/** A closed request's terms, for a new quote. Each one is a new attempt, even on the same request. */
interface Requote extends SwapDraft {
  poolId: string;
  attempt: number;
}

/** The amount as a trader types it, without the zeros the ledger pads it with. */
function typedAmount(swap: Swap): string {
  const amount = parseDecimal(swap.amountIn);
  return amount ? decimalText(amount) : swap.amountIn;
}

/** True once the venue's latest page carries the request, or there is none to wait for. */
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
  onPoolId,
  onViewActivity,
}: {
  onGoToOnboarding: () => void;
  onGoToPools?: () => void;
  /**
   * The pool the trader arrived for, from the dashboard. A pool the ledger
   * has not opened to them is ignored, exactly as an unknown one is.
   */
  initialPoolId?: string;
  onPoolId?: (poolId: string) => void;
  onViewActivity?: (requestId?: string) => void;
}) {
  const client = useDexClient();
  const wallet = useWallet();
  const [poolId, setPoolId] = useState(initialPoolId ?? '');
  /**
   * A request whose submission left but whose outcome never came back.
   *
   * It is read from the venue until it appears, because the signature is
   * already spent: signing again would be a second request, not a retry.
   */
  const [recovering, setRecovering] = useState<string>();
  const recoveringRef = useRef(recovering);
  recoveringRef.current = recovering;
  const [requote, setRequote] = useState<Requote>();
  /** Requests the venue refused to sign again. Their deadline would show it only later. */
  const [closed, setClosed] = useState<readonly string[]>([]);
  /** The quote the ticket holds. Its request is the ticket's to sign, not the pending list's. */
  const [ticketQuoteId, setTicketQuoteId] = useState<string>();
  const [ticketRequestId, setTicketRequestId] = useState<string>();
  const ticket = useRef<HTMLDivElement>(null);

  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client], {
    pollWhile: () => true,
  });
  const activity = useAsync((signal) => client.swaps.activity({ limit: PAGE_SIZE }, { signal }), [client], {
    pollWhile: (page) => hasOutstanding(page) || !shows(page, recoveringRef.current),
    intervalMs: (page) =>
      pollingInterval((page?.items.some(hasPendingSwapOperation) ?? false) || !shows(page, recoveringRef.current)),
  });

  /** The venue filters elapsed preparations before paging; older live requests still remain available. */
  const prepared = useAsync(
    async (signal) => {
      const items = new Map<string, Swap>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        signal.throwIfAborted();
        const page = await client.activity(
          {
            status: 'PREPARED',
            unfinished: true,
            limit: PAGE_SIZE,
            ...(cursor ? { cursor } : {}),
          },
          { signal },
        );
        for (const item of page.items) {
          if (item.type === 'swap') items.set(item.request.swapId, item.request);
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && cursors.has(cursor)) throw new Error('Pending request pagination did not advance.');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return {
        items: [...items.values()],
        nextCursor: null,
      } satisfies SwapActivityPage;
    },
    [client],
    { pollWhile: () => true, retryInitialError: true },
  );

  // The ledger moved this trader's funds whenever a request changed, so what
  // they hold is read again rather than assumed. A request that left the
  // signature stage leaves the pending list too.
  useChange(lifecycle(activity.data), () => {
    balances.reload();
    prepared.reload();
  });
  useChange(lifecycle(prepared.data), balances.reload);
  const pending = (prepared.data?.items ?? []).filter(
    (swap) => swap.status === 'PREPARED' && !closed.includes(swap.swapId) && swap.quoteId !== ticketQuoteId,
  );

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
  const draft = requote && requote.poolId === selected?.poolId ? requote : undefined;

  const pool = useAsync((signal) => client.pools.get(selected!.poolId, { signal }), [client, selected?.poolId], {
    enabled: selected !== undefined,
  });

  if (onboarding.loading && onboarding.data === undefined) {
    return <Loading label="Loading your account" />;
  }
  if (onboarding.error && onboarding.data === undefined) {
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;
  }

  return (
    <div className="dx-swap-desk fade-in">
      <PageHeader title={TRADE_SECTION_LABEL} />

      {catalogue.error && catalogue.data !== undefined ? (
        <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
      ) : null}

      {access.error && access.data !== undefined ? (
        <RefreshFailure error={access.error} onRetry={access.reload} />
      ) : null}

      <div ref={ticket} className="dx-swap-center scroll-mt-20">
        {prepared.loading && prepared.data === undefined ? (
          <SkeletonRows label="Loading pending swaps" rows={2} />
        ) : null}
        {prepared.error ? (
          <Banner
            className="mb-5"
            variant="warning"
            title="Could not load pending swaps"
            size="compact"
            dismissible={false}
          >
            {prepared.error.message}{' '}
            <Button variant="ghost" size="sm" onClick={prepared.reload}>
              Try again
            </Button>
          </Banner>
        ) : null}
        <PendingSwaps
          swaps={pending}
          heldRequestId={ticketRequestId}
          balances={balances.data?.balances ?? []}
          signer={signer}
          openPoolIds={openPoolIds}
          onClosed={(swap) => {
            setClosed((seen) => [...seen, swap.swapId]);
            setPoolId(swap.poolId);
            onPoolId?.(swap.poolId);
            setRequote((previous) => ({
              poolId: swap.poolId,
              direction: swap.direction,
              amountIn: typedAmount(swap),
              attempt: (previous?.attempt ?? 0) + 1,
            }));
            ticket.current?.scrollIntoView({
              behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
              block: 'start',
            });
          }}
          onChanged={() => {
            activity.reload();
            balances.reload();
            prepared.reload();
          }}
        />
        {selected ? (
          <SwapTicket
            key={draft ? `${selected.poolId}:${draft.attempt}` : selected.poolId}
            draft={draft}
            pools={open}
            accessUnavailable={access.error !== undefined}
            pool={pool}
            pause={selected}
            poolId={selected.poolId}
            onQuoteId={setTicketQuoteId}
            onRequestId={setTicketRequestId}
            onPoolId={(next) => {
              setRequote(undefined);
              setPoolId(next);
              onPoolId?.(next);
            }}
            balances={balances}
            signer={signer}
            unresolvedSwapId={recovering}
            swaps={activity.data?.items}
            onDispatched={(swapId) => {
              // Keep reading until the venue reports the dispatched request.
              setRecovering(swapId);
              activity.reload();
            }}
            onSubmitted={() => {
              activity.reload();
              balances.reload();
            }}
            onViewActivity={onViewActivity}
          />
        ) : (
          <Card>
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
    </div>
  );
}
