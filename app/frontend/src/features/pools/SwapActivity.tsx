import {
  DexClientError,
  type DexClient,
  type PoolSummary,
  type SwapRequest,
  type SwapSettlement,
} from '@canton-dex/client';
import { approveCip103SwapRecovery, isUserRejection } from '@canton-dex/client/wallets';
import { createVenueClock, SwapListQuery } from '@canton-dex/shared';
import { Badge, Button, LoadingButton } from '@openzeppelin/ui-components';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletAttempt } from '../../app/walletAttempt';
import { DefinitionList } from './DefinitionList';
import {
  focusShownElement,
  formatPoolPair,
  formatSwapTermLines,
  getSwapLegs,
  getSwapSettlement,
  isAccessRefused,
  isRejectedSignature,
  poolLoadErrorMessage,
  type SwapLeg,
  type SwapSettlementState,
  verifySnapFingerprint,
} from './helpers';
import { useRequestPages } from './useRequestPages';
import { LocalTime } from '../../app/LocalTime';
import { SnapKeyIndexField } from '../../app/SnapKeyIndexField';
import { formatCount, parseSnapKeyIndex, toError } from '../../app/helpers';
import { LoadMoreButton, RefreshButton, RequestSearchForm } from './RequestListToolbar';
import { getSwapSettlementView, SettlementResult } from './RequestSettlement';
import {
  createDateColumn,
  createLinesColumn,
  createPoolColumn,
  createSettlementColumn,
  RequestDataTable,
  RequestDetailsDialog,
  RequestTableCard,
} from './RequestTable';
import { useTimeReached } from './useTimeReached';

const RECOVERY_CHECK_INTERVAL_MS = 2_000;
const RECOVERY_CHECK_TIMEOUT_MS = 30_000;
/** A trader without a verified party sees the list after a passive check finds the party, or at once on Check again. */
const PARTY_CHECK_INTERVAL_MS = 60_000;
const SETTLEMENT_CHECK_FIRST_MS = 2_000;
const SETTLEMENT_CHECK_MAX_MS = 30_000;
/** The settlement states that the venue can still change without the trader. */
const unsettledStates = new Set<SwapSettlementState>(['queued', 'settling', 'deferred', 'returning']);

/**
 * The CIP-0103 wallet received the request, the venue received the Snap signature, or the answer never came back.
 */
type RecoveryDestination = 'wallet' | 'venue' | 'unknown';

const destinationNotes: Record<RecoveryDestination, string> = {
  wallet: 'Your wallet was asked to withdraw the allocation.',
  venue: 'The venue received your signed withdrawal.',
  unknown: 'Your signed withdrawal may have reached Canton.',
};

type RecoveryProgress = { token: symbol } & (
  | { outcome: 'signing' | 'confirmed'; error?: never }
  | { outcome: 'unconfirmed'; error?: Error }
  | { outcome: 'pending'; destination: RecoveryDestination; error?: Error }
  | { outcome: 'rejected'; error: Error }
);
type Recoveries = Partial<Record<SwapLeg, RecoveryProgress>>;
const noRecoveries: Recoveries = {};

/** What a settlement state means for the funds of the trader. A settled swap shows its payout instead. */
const settlementNotes: Partial<Record<SwapSettlementState, string>> = {
  queued: 'The venue can settle several swaps together, in the order Canton recorded them.',
  settling: 'The venue submitted the settlement. This list shows the result when Canton records it.',
  deferred:
    'The venue could not settle the swap at the current pool state. It tries again after a short wait or when the pool state changes, before the settlement deadline.',
  skipped: 'The venue could not settle the swap.',
  returning: 'The venue cancels the swap and returns your funds.',
  withdrawn: 'An allocation was withdrawn, so the venue cannot settle this swap.',
};

const isFinalSettlement = (settlement: SwapSettlement | undefined) =>
  settlement?.outcome === 'settled' || settlement?.outcome === 'returned';

/**
 * Adds a later list row of the same swap to the shown row. A later read can lag the ledger evidence of an earlier one,
 * so the evidence of a withdrawal and a final settlement stay. The other settlement states come from the later row.
 */
function mergeSwapEvidence(shown: SwapRequest, row: SwapRequest): SwapRequest {
  const settlement = isFinalSettlement(shown.settlement) ? shown.settlement : row.settlement;
  return {
    ...row,
    inputReturned: shown.inputReturned || row.inputReturned,
    outputReleased: shown.outputReleased || row.outputReleased,
    ...(settlement && { settlement }),
  };
}

/** The shown swap with the withdrawals that Canton confirmed after the trader asked for them. */
const getEvidencedSwap = (shown: SwapRequest, recoveries: Recoveries): SwapRequest => ({
  ...shown,
  inputReturned: shown.inputReturned || recoveries.input?.outcome === 'confirmed',
  outputReleased: shown.outputReleased || recoveries.output?.outcome === 'confirmed',
});

/**
 * Searches the trader's list by what follows the request ID in the swap ID, since a request ID from another client can
 * hold text the search refuses. The input allocation then picks the pair.
 */
const getSwapSearch = ({ swapId, terms }: SwapRequest) => swapId.slice(`swap:${terms.requestId}`.length);

/** The venue pages swaps by their input allocation. */
const getSwapKey = (swap: SwapRequest) => swap.inputAllocation;

/** The listed swaps with the evidence of earlier reads, and the withdrawals of their allocations. */
interface ShownSwaps {
  items: readonly SwapRequest[] | undefined;
  swaps: ReadonlyMap<string, SwapRequest>;
  recoveries: ReadonlyMap<string, Recoveries>;
}

/**
 * Keeps the evidence and the withdrawals of each listed swap by its key, so that they stay while its details close or
 * its tab hides. A swap that leaves the list forgets them, as before a new search.
 */
function useShownSwaps(items: readonly SwapRequest[] | undefined) {
  const [shown, setShown] = useState<ShownSwaps>({ items: undefined, swaps: new Map(), recoveries: new Map() });
  let current = shown;
  if (shown.items !== items) {
    const keys = new Set(items?.map(getSwapKey));
    current = {
      items,
      swaps: new Map(
        items?.map((row) => {
          const previous = shown.swaps.get(getSwapKey(row));
          return [getSwapKey(row), previous ? mergeSwapEvidence(previous, row) : row];
        }),
      ),
      recoveries: new Map([...shown.recoveries].filter(([key]) => keys.has(key))),
    };
    setShown(current);
  }
  const setRecoveries = useCallback((key: string, action: SetStateAction<Recoveries>) => {
    setShown((previous) => {
      const before = previous.recoveries.get(key) ?? noRecoveries;
      const after = typeof action === 'function' ? action(before) : action;
      return after === before ? previous : { ...previous, recoveries: new Map(previous.recoveries).set(key, after) };
    });
  }, []);
  return { swaps: current.swaps, recoveries: current.recoveries, setRecoveries };
}

/** Follows a submitted recovery in the trader's list until the venue indexes the withdrawal of its allocation. */
function useRecoveryEvidence(
  client: DexClient,
  swap: SwapRequest,
  leg: SwapLeg,
  progress: RecoveryProgress | undefined,
  setRecoveries: Dispatch<SetStateAction<Recoveries>>,
) {
  const { inputAllocation } = swap;
  const search = getSwapSearch(swap);
  useEffect(() => {
    if (progress?.outcome !== 'pending') return;
    const { token } = progress;
    const controller = new AbortController();
    let nextCheck: ReturnType<typeof setTimeout>;
    const timeout = setTimeout(() => {
      finish('unconfirmed');
    }, RECOVERY_CHECK_TIMEOUT_MS);

    function finish(outcome: 'confirmed' | 'unconfirmed', error?: Error) {
      if (controller.signal.aborted) return;
      controller.abort();
      const next = { token, outcome, ...(error && { error }) };
      setRecoveries((current) => (current[leg] === progress ? { ...current, [leg]: next } : current));
    }

    async function checkRecovery() {
      // A failed read is tried again, unless the venue refused the session or access.
      const page = await client.swaps
        .listOwnSwapRequests({ search, signal: controller.signal })
        .catch((cause: unknown) => {
          if (isAccessRefused(cause)) finish('unconfirmed', toError(cause));
        });
      if (controller.signal.aborted) return;
      const listed = page?.items.find((item) => item.inputAllocation === inputAllocation);
      if (listed && (leg === 'input' ? listed.inputReturned : listed.outputReleased)) finish('confirmed');
      else nextCheck = setTimeout(() => void checkRecovery(), RECOVERY_CHECK_INTERVAL_MS);
    }

    void checkRecovery();
    return () => {
      controller.abort();
      clearTimeout(timeout);
      clearTimeout(nextCheck);
    };
  }, [client, inputAllocation, search, leg, progress, setRecoveries]);
}

/**
 * What the row shows of the withdrawals of its open allocations, since their actions are in the details. A withdrawal
 * is in progress while the action runs or while a sent withdrawal waits for its bounded confirmation. A `signing`
 * progress that the action left after a failure does not count: the error of the action or of a leg asks for attention.
 */
function getRecoverySignal(
  progresses: readonly (RecoveryProgress | undefined)[],
  { pending, failed, available }: { pending: boolean; failed: boolean; available: boolean },
) {
  if (pending || progresses.some((progress) => progress?.outcome === 'pending')) return 'Withdrawal in progress';
  if (failed || progresses.some((progress) => progress?.outcome === 'rejected' || progress?.outcome === 'unconfirmed'))
    return 'Withdrawal needs attention';
  return available ? 'Withdrawal available' : undefined;
}

/**
 * The reference of one swap request, which opens its details: the ledger evidence of each allocation and their
 * recovery after the deadline. The recovery runs here, so it goes on while the details are closed or the tab is hidden.
 */
function SwapActivityRequest({
  client,
  swap,
  pool,
  getVenueTimeMs,
  keyIndexText,
  onKeyIndexChange,
  recoveries,
  setRecoveries,
  inactive,
}: {
  client: DexClient;
  /** The shown swap, with the evidence of earlier reads. */
  swap: SwapRequest;
  pool: PoolSummary | undefined;
  getVenueTimeMs: () => number;
  /** The Snap key index as the trader entered it. */
  keyIndexText: string;
  onKeyIndexChange: (text: string) => void;
  recoveries: Recoveries;
  setRecoveries: (key: string, action: SetStateAction<Recoveries>) => void;
  inactive: boolean;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const { session, wallet, verify, withReservation } = useWalletAttempt();
  // The allocations open strictly after the deadline.
  const deadlinePassed = useTimeReached(Date.parse(swap.terms.settlementDeadline) + 1, getVenueTimeMs);
  const key = getSwapKey(swap);
  const setRowRecoveries = useCallback<Dispatch<SetStateAction<Recoveries>>>(
    (action) => {
      setRecoveries(key, action);
    },
    [setRecoveries, key],
  );
  const [recovering, setRecovering] = useState<SwapLeg>();
  const evidenced = getEvidencedSwap(swap, recoveries);
  const { amountIn, minOut, payout, legs } = getSwapLegs(evidenced, pool);
  const settlement = getSwapSettlement(evidenced);
  const hasOpenLeg = legs.some(({ done }) => !done);
  const isLegDone = (leg: SwapLeg) => legs.some((item) => item.leg === leg && item.done);
  const keyIndex = parseSnapKeyIndex(keyIndexText);
  const canRecover = Boolean(wallet || (session && keyIndex !== undefined));
  useRecoveryEvidence(client, swap, 'input', isLegDone('input') ? undefined : recoveries.input, setRowRecoveries);
  useRecoveryEvidence(client, swap, 'output', isLegDone('output') ? undefined : recoveries.output, setRowRecoveries);

  // The venue lists only the swaps of the account's verified party. The recovery endpoints use the owner of the listed
  // swap, so the recovery needs no pool grant or onboarding.
  const recovery = useAction(async (leg: SwapLeg) => {
    if (!session && !wallet) return;
    const token = Symbol();
    function updateRecovery(progress: RecoveryProgress) {
      setRowRecoveries((current) => {
        const previous = current[leg];
        if (
          previous?.token !== token ||
          previous.outcome === 'confirmed' ||
          previous.outcome === 'rejected' ||
          (progress.outcome === 'pending' && progress.destination === 'wallet' && previous.outcome !== 'signing')
        )
          return current;
        return { ...current, [leg]: progress };
      });
    }
    function markPending(destination: RecoveryDestination, error?: Error) {
      updateRecovery({ token, outcome: 'pending', destination, ...(error && { error }) });
      focusShownElement(title.current);
    }
    const verifyCurrentWallet = () => {
      verify('The wallet connection changed. Try the withdrawal again.');
    };
    setRecovering(leg);
    setRowRecoveries((current) => ({ ...current, [leg]: { token, outcome: 'signing' } }));
    if (session) {
      if (keyIndex === undefined) return;
      const preparation = await client.swaps.prepareSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      const signed = await session.wallet.signSwapRecovery(preparation, swap, leg, swap.partyId, keyIndex);
      verifySnapFingerprint(signed.fingerprint, preparation.signerFingerprint, keyIndex);
      verifyCurrentWallet();
      const { signature } = signed;
      const result = await client.swaps.submitSwapRecovery(preparation, { signature }).catch((cause: unknown) => {
        if (!isRejectedSignature(cause)) markPending('unknown');
        throw cause;
      });
      if (result.outcome === 'expired')
        throw new Error('The withdrawal expired before Canton recorded it. Withdraw the allocation again.');
      if (result.outcome === 'confirmed') {
        updateRecovery({ token, outcome: 'confirmed' });
        focusShownElement(title.current);
      } else markPending('venue');
      return;
    }
    if (!wallet) return;
    await withReservation(async () => {
      const allocation = await client.swaps.loadSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      await approveCip103SwapRecovery(wallet, allocation, swap, leg, swap.partyId, (error) => {
        if (isUserRejection(error)) updateRecovery({ token, outcome: 'rejected', error });
        else markPending('unknown', error);
      });
    });
    markPending('wallet');
  });

  // The error of the last withdrawal belongs to its leg, and no longer counts once Canton confirms that leg.
  const actionError = recovering && !isLegDone(recovering) ? recovery.error : undefined;
  const signal = getRecoverySignal(
    legs.flatMap(({ leg, done }) => (done ? [] : [recoveries[leg]])),
    { pending: recovery.pending, failed: actionError !== undefined, available: hasOpenLeg && deadlinePassed },
  );
  const settlementView = getSwapSettlementView(evidenced, pool);
  return (
    <span className="request-table-lines">
      <RequestDetailsDialog
        name="Swap request"
        reference={swap.terms.requestId}
        settlement={settlementView}
        caption={
          <>
            Created <LocalTime time={swap.createdAt} />
          </>
        }
        inactive={inactive}
        titleRef={title}
      >
        <DefinitionList
          rows={[
            ['Swap terms', `${amountIn} for at least ${minOut}`],
            ['Settlement deadline', <LocalTime key="deadline" time={swap.terms.settlementDeadline} />],
            ['Request ID', <code key="request">{swap.terms.requestId}</code>],
            ...(pool ? ([['Pool', formatPoolPair(pool)]] as const) : []),
            ['Pool ID', <code key="pool">{swap.poolId}</code>],
          ]}
        />
        <SettlementResult settlement={settlementView} note={settlementNotes[settlement.state]}>
          {payout && (
            <DefinitionList
              rows={[
                ['You received', <span key="payout">{payout.amountOut}</span>],
                ['Swap receipt', <code key="receipt">{payout.receiptCid}</code>],
              ]}
            />
          )}
        </SettlementResult>
        <section className="grid gap-3 border-t pt-4 text-sm">
          <h3 className="font-semibold">Allocations</h3>
          <p className="pool-caption">
            Each swap locks the tokens you pay and authorizes receipt of the other token. The venue settles the swap at
            the current pool price, or returns your funds. After the settlement deadline, you can withdraw each
            allocation that is still open, also without pool access.
          </p>
          {session && hasOpenLeg && deadlinePassed && (
            <div className="max-w-xs">
              <SnapKeyIndexField value={keyIndexText} disabled={false} onChange={onKeyIndexChange} />
            </div>
          )}
          <ul className="grid gap-3">
            {legs.map(({ leg, name, allocation, done, state, recover }) => {
              const progress = recoveries[leg];
              return (
                <li key={leg} className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                  <span className="grid gap-1">
                    {name}
                    <code title={allocation} className="text-muted-foreground text-xs wrap-anywhere">
                      {allocation}
                    </code>
                  </span>
                  <span className="flex flex-wrap items-center gap-3">
                    <Badge tone={done ? 'success' : 'neutral'} label={state} />
                    {!done && deadlinePassed && (
                      <LoadingButton
                        type="button"
                        size="sm"
                        variant="outline"
                        loading={recovery.pending && recovering === leg}
                        disabled={!canRecover || recovery.pending || progress?.outcome === 'pending'}
                        onClick={() => void recovery.perform(leg)}
                      >
                        {recover}
                      </LoadingButton>
                    )}
                  </span>
                  {!done && progress?.outcome === 'pending' && (
                    <p className="pool-caption basis-full">
                      {destinationNotes[progress.destination]} This list shows the change when Canton records it.
                    </p>
                  )}
                  {!done && progress?.outcome === 'unconfirmed' && (
                    <p className="pool-caption basis-full">
                      Canton has not confirmed this withdrawal. Refresh swap activity or request the withdrawal again.
                    </p>
                  )}
                  {!done && (
                    <ErrorBanner error={progress?.error} title="Could not withdraw the allocation" size="compact" />
                  )}
                  {!done && leg === recovering && (
                    <ErrorBanner error={actionError} title="Could not withdraw the allocation" size="compact" />
                  )}
                </li>
              );
            })}
          </ul>
          {hasOpenLeg && !deadlinePassed && (
            <p className="pool-caption">You can withdraw the open allocations after the settlement deadline.</p>
          )}
          {hasOpenLeg && deadlinePassed && !session && !wallet && (
            <ActionNotice>Connect the wallet for your verified party to withdraw.</ActionNotice>
          )}
        </section>
      </RequestDetailsDialog>
      {signal && <span className="request-table-signal">{signal}</span>}
    </span>
  );
}

/**
 * The trader's swap requests, newest first, in the table of the operator's requests without the trader's party.
 * Recovery needs only the trader's verified party, so it works after the pool access or the onboarding approval ends.
 * While `active` is false, as in a hidden tab, the list is not read again on its own; a recovery the trader asked for
 * still waits for its confirmation.
 */
export function SwapActivity({ client, active = true }: { client: DexClient; active?: boolean }) {
  const [keyIndexText, setKeyIndexText] = useState('0');
  const pages = useRequestPages(client.swaps.listOwnSwapRequests, getSwapKey);
  const { results, search, pending, failure, refresh, rereadLoaded } = pages;
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const poolsById = new Map(pools.data?.map((pool) => [pool.poolId, pool]));
  const findPool = (poolId: string) => poolsById.get(poolId);
  const { swaps, recoveries, setRecoveries } = useShownSwaps(results?.items);
  const reportedAtMs = results?.reportedAtMs;
  const getVenueTimeMs = useMemo(
    () => (reportedAtMs === undefined ? Date.now : createVenueClock(reportedAtMs)),
    [reportedAtMs],
  );
  const requiresParty = failure?.error instanceof DexClientError && failure.error.hasCode('PARTY_REQUIRED');
  useEffect(() => {
    if (!requiresParty || !active) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, PARTY_CHECK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [requiresParty, active, refresh]);

  // The rows whose settlement can still change, by state, so that a change restarts the checks from the first wait.
  const unsettled = (results?.items ?? [])
    .flatMap((row) => {
      const { state } = getSwapSettlement(row);
      return unsettledStates.has(state) ? [`${row.inputAllocation}:${state}`] : [];
    })
    .join();
  useEffect(() => {
    if (!unsettled || !active) return;
    let waitMs = SETTLEMENT_CHECK_FIRST_MS;
    let paused = false;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      if (document.hidden) {
        paused = true;
        return;
      }
      await rereadLoaded();
      if (stopped) return;
      waitMs = Math.min(waitMs * 2, SETTLEMENT_CHECK_MAX_MS);
      timer = setTimeout(() => void check(), waitMs);
    }
    function resume() {
      if (!paused || document.hidden) return;
      paused = false;
      void check();
    }
    timer = setTimeout(() => void check(), waitMs);
    document.addEventListener('visibilitychange', resume);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [unsettled, active, rereadLoaded]);

  if (requiresParty)
    return (
      <div className="flex flex-wrap items-center gap-3">
        <p role="status">Verify your party to see your swaps.</p>
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void refresh()}>
          Check again
        </Button>
      </div>
    );

  const getRecoveries = (swap: SwapRequest) => recoveries.get(getSwapKey(swap)) ?? noRecoveries;
  return (
    <RequestTableCard
      search={
        <RequestSearchForm
          onSearch={(text) => void pages.searchFor(text)}
          pending={pending}
          label="Swap activity"
          searchLabel="Search swaps"
          placeholder="Search by request or pool ID"
          maxLength={SwapListQuery.properties.search.maxLength}
        />
      }
      count={results && `${formatCount(results.items.length, 'swap')} loaded`}
      refresh={<RefreshButton onRefresh={() => void refresh()} pending={pending} />}
    >
      {pools.error && (
        <div className="request-table-notice">
          <ErrorBanner error={pools.error} title={poolLoadErrorMessage} size="compact" onRetry={pools.reload} />
        </div>
      )}
      {failure && (
        <div className="request-table-notice">
          <ErrorBanner error={failure.error} title="Could not load swap activity" onRetry={() => void pages.retry()} />
        </div>
      )}
      {pending && !results && (
        <p role="status" className="request-table-notice">
          Loading swap activity…
        </p>
      )}
      {results && (
        <RequestDataTable<SwapRequest>
          name={{ 'aria-label': 'Swaps' }}
          rows={results.items.map((row) => swaps.get(getSwapKey(row)) ?? row)}
          getRowKey={getSwapKey}
          empty={search ? 'No matching swaps.' : 'No swaps yet.'}
          columns={[
            {
              id: 'request',
              header: 'Request',
              headerClassName: 'request-table-col-request',
              cell: (swap) => (
                <SwapActivityRequest
                  client={client}
                  swap={swap}
                  pool={findPool(swap.poolId)}
                  getVenueTimeMs={getVenueTimeMs}
                  keyIndexText={keyIndexText}
                  onKeyIndexChange={setKeyIndexText}
                  recoveries={getRecoveries(swap)}
                  setRecoveries={setRecoveries}
                  inactive={!active}
                />
              ),
            },
            createPoolColumn<SwapRequest>(findPool),
            createLinesColumn<SwapRequest>('terms', 'Swap terms', (swap) =>
              formatSwapTermLines(swap, findPool(swap.poolId)),
            ),
            createSettlementColumn<SwapRequest>('Settlement', (swap) =>
              getSwapSettlementView(getEvidencedSwap(swap, getRecoveries(swap)), findPool(swap.poolId)),
            ),
            createDateColumn<SwapRequest>('created', 'Created', ({ createdAt }) => createdAt),
          ]}
        />
      )}
      {results?.nextCursor && (
        <div className="request-table-footer">
          <LoadMoreButton onLoadMore={() => void pages.loadMore()} pending={pending} />
        </div>
      )}
    </RequestTableCard>
  );
}
