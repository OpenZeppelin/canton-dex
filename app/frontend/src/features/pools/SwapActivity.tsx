import {
  DexClientError,
  type DexClient,
  type PoolSummary,
  type SwapRequest,
  type SwapSettlement,
} from '@canton-dex/client';
import { approveCip103SwapRecovery, isUserRejection } from '@canton-dex/client/wallets';
import { createVenueClock, SwapListQuery } from '@canton-dex/shared';
import { Badge, Card, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { useWalletAttempt } from '../../app/walletAttempt';
import { DefinitionList } from './DefinitionList';
import {
  focusShownElement,
  formatShortId,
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
import { LoadMoreButton, RequestListToolbar } from './RequestListToolbar';
import { useTimeReached } from './useTimeReached';
import './pools.css';

const RECOVERY_CHECK_INTERVAL_MS = 2_000;
const RECOVERY_CHECK_TIMEOUT_MS = 30_000;
const PARTY_CHECK_INTERVAL_MS = 5_000;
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

/** What a settlement state means for the funds of the trader. A settled swap shows its payout instead. */
const settlementNotes: Partial<Record<SwapSettlementState, string>> = {
  queued: 'The venue settles the swaps of a pool one at a time, in the order Canton recorded them.',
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

/**
 * Searches the trader's list by what follows the request ID in the swap ID, since a request ID from another client can
 * hold text the search refuses. The input allocation then picks the pair.
 */
const getSwapSearch = ({ swapId, terms }: SwapRequest) => swapId.slice(`swap:${terms.requestId}`.length);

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

/** One swap request with the ledger evidence of each allocation, and their recovery after the deadline. */
function SwapActivityItem({
  client,
  swap,
  pool,
  getVenueTimeMs,
  keyIndex,
}: {
  client: DexClient;
  swap: SwapRequest;
  pool: PoolSummary | undefined;
  getVenueTimeMs: () => number;
  /** The Snap key index, or undefined while the trader's entry is not a valid index. */
  keyIndex: number | undefined;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { session, wallet, verify, withReservation } = useWalletAttempt();
  // The allocations open strictly after the deadline.
  const deadlinePassed = useTimeReached(Date.parse(swap.terms.settlementDeadline) + 1, getVenueTimeMs);
  const [recoveries, setRecoveries] = useState<Recoveries>({});
  const [recovering, setRecovering] = useState<SwapLeg>();
  const [listed, setListed] = useState(swap);
  const [shown, setShown] = useState(swap);
  if (listed !== swap) {
    setListed(swap);
    setShown(mergeSwapEvidence(shown, swap));
  }
  const evidenced = {
    ...shown,
    inputReturned: shown.inputReturned || recoveries.input?.outcome === 'confirmed',
    outputReleased: shown.outputReleased || recoveries.output?.outcome === 'confirmed',
  };
  const { amountIn, minOut, payout, legs } = getSwapLegs(evidenced, pool);
  const settlement = getSwapSettlement(evidenced);
  const settlementNote = settlementNotes[settlement.state];
  const hasOpenLeg = legs.some(({ done }) => !done);
  const isLegDone = (leg: SwapLeg) => legs.some((item) => item.leg === leg && item.done);
  const canRecover = Boolean(wallet || (session && keyIndex !== undefined));
  useRecoveryEvidence(client, swap, 'input', isLegDone('input') ? undefined : recoveries.input, setRecoveries);
  useRecoveryEvidence(client, swap, 'output', isLegDone('output') ? undefined : recoveries.output, setRecoveries);

  // The venue lists only the swaps of the account's verified party. The recovery endpoints use the owner of the listed
  // swap, so the recovery needs no pool grant or onboarding.
  const recovery = useAction(async (leg: SwapLeg) => {
    if (!session && !wallet) return;
    const token = Symbol();
    function updateRecovery(progress: RecoveryProgress) {
      setRecoveries((current) => {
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
      focusShownElement(heading.current);
    }
    const verifyCurrentWallet = () => {
      verify('The wallet connection changed. Try the withdrawal again.');
    };
    setRecovering(leg);
    setRecoveries((current) => ({ ...current, [leg]: { token, outcome: 'signing' } }));
    if (session) {
      if (keyIndex === undefined) return;
      const preparation = await client.swaps.prepareSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      const signed = await session.wallet.signSwapRecovery(preparation, shown, leg, shown.partyId, keyIndex);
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
        focusShownElement(heading.current);
      } else markPending('venue');
      return;
    }
    if (!wallet) return;
    await withReservation(async () => {
      const allocation = await client.swaps.loadSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      await approveCip103SwapRecovery(wallet, allocation, shown, leg, shown.partyId, (error) => {
        if (isUserRejection(error)) updateRecovery({ token, outcome: 'rejected', error });
        else markPending('unknown', error);
      });
    });
    markPending('wallet');
  });

  return (
    <Card role="group" aria-labelledby={headingId} className="grid min-w-0 gap-4 rounded-3xl p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold">
          {amountIn} for at least {minOut}
        </h3>
        <span className="pool-caption">
          {pool?.name ?? formatShortId(swap.poolId)} · Created <LocalTime time={swap.createdAt} />
        </span>
      </div>
      <DefinitionList
        rows={[
          ['Settlement', settlement.label],
          ...(payout
            ? ([
                [
                  'You received',
                  <span key="payout" className="tabular-nums">
                    {payout.amountOut}
                  </span>,
                ],
                [
                  'Swap receipt',
                  <code key="receipt" title={payout.receiptCid} className="text-xs">
                    {formatShortId(payout.receiptCid)}
                  </code>,
                ],
              ] as const)
            : []),
          ...(settlement.reason
            ? ([
                [
                  'Reason',
                  <code key="reason" className="text-xs">
                    {settlement.reason}
                  </code>,
                ],
              ] as const)
            : []),
          ['Settlement deadline', <LocalTime key="deadline" time={swap.terms.settlementDeadline} />],
          [
            'Request reference',
            <code key="request" title={swap.terms.requestId} className="text-xs">
              {formatShortId(swap.terms.requestId)}
            </code>,
          ],
        ]}
      />
      {settlementNote && <p className="pool-caption">{settlementNote}</p>}
      <ul aria-label="Allocations" className="grid gap-3">
        {legs.map(({ leg, name, allocation, done, state, recover }) => {
          const progress = recoveries[leg];
          return (
            <li key={leg} className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
              <span className="grid gap-1 text-sm">
                {name}
                <code title={allocation} className="text-muted-foreground text-xs">
                  {formatShortId(allocation)}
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
      <ErrorBanner error={recovery.error} title="Could not withdraw the allocation" size="compact" />
    </Card>
  );
}

/** The venue pages swaps by their input allocation. */
const getSwapKey = (swap: SwapRequest) => swap.inputAllocation;

/**
 * The trader's swap requests, newest first. Recovery needs only the trader's verified party, so it works after the
 * pool access or the onboarding approval ends.
 */
export function SwapActivity({ client }: { client: DexClient }) {
  const [keyIndexText, setKeyIndexText] = useState('0');
  const { snapSession } = useWalletConnection();
  const pages = useRequestPages(client.swaps.listOwnSwapRequests, getSwapKey);
  const { results, search, pending, failure, refresh, rereadLoaded } = pages;
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const poolsById = new Map(pools.data?.map((pool) => [pool.poolId, pool]));
  const reportedAtMs = results?.reportedAtMs;
  const getVenueTimeMs = useMemo(
    () => (reportedAtMs === undefined ? Date.now : createVenueClock(reportedAtMs)),
    [reportedAtMs],
  );
  const requiresParty = failure?.error instanceof DexClientError && failure.error.hasCode('PARTY_REQUIRED');
  useEffect(() => {
    if (!requiresParty) return;
    const timer = setInterval(() => void refresh(), PARTY_CHECK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [requiresParty, refresh]);

  // The rows whose settlement can still change, by state, so that a change restarts the checks from the first wait.
  const unsettled = (results?.items ?? [])
    .flatMap((row) => {
      const { state } = getSwapSettlement(row);
      return unsettledStates.has(state) ? [`${row.inputAllocation}:${state}`] : [];
    })
    .join();
  useEffect(() => {
    if (!unsettled) return;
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
  }, [unsettled, rereadLoaded]);

  if (requiresParty) return <p role="status">Verify your party to see your swaps.</p>;

  return (
    <div className="flex flex-col gap-6">
      <p className="text-muted-foreground text-sm">
        Each swap locks the tokens you pay and authorizes receipt of the other token. The venue settles the swap at the
        current pool price, or returns your funds. After the settlement deadline, you can withdraw each allocation that
        is still open, also without pool access.
      </p>
      {snapSession && (
        <div className="max-w-xs">
          <SnapKeyIndexField value={keyIndexText} disabled={false} onChange={setKeyIndexText} />
        </div>
      )}
      <RequestListToolbar
        pages={pages}
        label="Swap activity"
        searchLabel="Search swaps"
        placeholder="Search by request or pool ID"
        maxLength={SwapListQuery.properties.search.maxLength}
      />
      <ErrorBanner error={pools.error} title={poolLoadErrorMessage} size="compact" onRetry={pools.reload} />
      {failure && (
        <ErrorBanner error={failure.error} title="Could not load swap activity" onRetry={() => void pages.retry()} />
      )}
      {pending && !results && <p role="status">Loading swap activity…</p>}
      {results && (
        <p className="pool-caption" aria-live="polite" aria-atomic="true">
          {formatCount(results.items.length, 'swap')} loaded
        </p>
      )}
      {results?.items.length === 0 && <p>{search ? 'No matching swaps.' : 'No swaps yet.'}</p>}
      {results && results.items.length > 0 && (
        <ul aria-label="Swaps" className="grid gap-4">
          {results.items.map((swap) => (
            <li key={swap.inputAllocation}>
              <SwapActivityItem
                client={client}
                swap={swap}
                pool={poolsById.get(swap.poolId)}
                getVenueTimeMs={getVenueTimeMs}
                keyIndex={parseSnapKeyIndex(keyIndexText)}
              />
            </li>
          ))}
        </ul>
      )}
      <LoadMoreButton pages={pages} className="self-center" />
    </div>
  );
}
