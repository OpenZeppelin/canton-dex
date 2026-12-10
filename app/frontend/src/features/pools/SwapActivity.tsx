import type { DexClient, PoolSummary, SwapRequest, SwapSettlement } from '@canton-dex/client';
import { approveCip103SwapRecovery, isUserRejection } from '@canton-dex/client/wallets';
import { createVenueClock, SwapListQuery } from '@canton-dex/shared';
import { Badge, Button, Card, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { DefinitionList } from './DefinitionList';
import {
  focusShownElement,
  formatShortId,
  getSwapLegs,
  getSwapSettlement,
  isRejectedSignature,
  parseSnapKeyIndex,
  poolLoadErrorMessage,
  type SwapLeg,
  type SwapSettlementState,
} from './helpers';
import { useRequestPages } from './useRequestPages';
import { SnapKeyIndexField } from './SnapKeyIndexField';
import { useTimeReached } from './useTimeReached';
import './pools.css';

const RECOVERY_CHECK_INTERVAL_MS = 2_000;
const RECOVERY_CHECK_TIMEOUT_MS = 30_000;
const PARTY_CHECK_INTERVAL_MS = 5_000;

/**
 * The CIP-0103 wallet received the request, the venue received the Snap signature, or the answer never came back.
 */
type Submission = 'wallet' | 'venue' | 'unknown';

const submissionNotes: Record<Submission, string> = {
  wallet: 'Your wallet was asked to withdraw the allocation.',
  venue: 'The venue received your signed withdrawal.',
  unknown: 'Your signed withdrawal may have reached Canton.',
};

type WithdrawalProgress = { attempt: symbol } & (
  | { outcome: 'signing' | 'confirmed' | 'unconfirmed'; error?: never }
  | { outcome: 'pending'; source: Submission; error?: Error }
  | { outcome: 'rejected'; error: Error }
);
type Withdrawals = Partial<Record<SwapLeg, WithdrawalProgress>>;

/** What a settlement state means for the funds of the trader. A settled swap shows its payout instead. */
const settlementNotes: Partial<Record<SwapSettlementState, string>> = {
  queued: 'The venue settles the swaps of a pool one at a time, in the order Canton recorded them.',
  settling: 'The venue submitted the settlement. This list shows the result when Canton records it.',
  deferred:
    'The venue could not settle the swap at the current pool state. It tries again when the pool state changes, before the settlement deadline.',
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

function useWithdrawalEvidence(
  client: DexClient,
  inputAllocation: string,
  leg: SwapLeg,
  expectedCid: string,
  withdrawal: WithdrawalProgress | undefined,
  setWithdrawals: Dispatch<SetStateAction<Withdrawals>>,
) {
  useEffect(() => {
    if (withdrawal?.outcome !== 'pending') return;
    const { attempt } = withdrawal;
    const controller = new AbortController();
    let nextCheck: ReturnType<typeof setTimeout>;
    const timeout = setTimeout(() => {
      finish('unconfirmed');
    }, RECOVERY_CHECK_TIMEOUT_MS);

    function finish(outcome: 'confirmed' | 'unconfirmed') {
      if (controller.signal.aborted) return;
      controller.abort();
      setWithdrawals((current) =>
        current[leg] === withdrawal ? { ...current, [leg]: { attempt, outcome } } : current,
      );
    }

    async function checkWithdrawal() {
      const status = await client.swaps
        .loadSwapRecoveryStatus(inputAllocation, leg, { signal: controller.signal })
        .catch(() => undefined);
      if (controller.signal.aborted) return;
      if (
        status?.outcome === 'confirmed' &&
        status.inputAllocation === inputAllocation &&
        status.leg === leg &&
        status.allocationCid === expectedCid
      )
        finish('confirmed');
      else nextCheck = setTimeout(() => void checkWithdrawal(), RECOVERY_CHECK_INTERVAL_MS);
    }

    void checkWithdrawal();
    return () => {
      controller.abort();
      clearTimeout(timeout);
      clearTimeout(nextCheck);
    };
  }, [client, inputAllocation, leg, expectedCid, withdrawal, setWithdrawals]);
}

/** One swap request with the ledger evidence of each allocation, and its withdrawal after the deadline. */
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
  const { connection, snapSession, cip103Wallet } = useWalletConnection();
  // The allocations open strictly after the deadline.
  const deadlinePassed = useTimeReached(Date.parse(swap.terms.settlementDeadline) + 1, getVenueTimeMs);
  const [withdrawals, setWithdrawals] = useState<Withdrawals>({});
  const [recovering, setRecovering] = useState<SwapLeg>();
  const [listed, setListed] = useState(swap);
  const [shown, setShown] = useState(swap);
  if (listed !== swap) {
    setListed(swap);
    setShown(mergeSwapEvidence(shown, swap));
  }
  const evidenced = {
    ...shown,
    inputReturned: shown.inputReturned || withdrawals.input?.outcome === 'confirmed',
    outputReleased: shown.outputReleased || withdrawals.output?.outcome === 'confirmed',
  };
  const { amountIn, minOut, payout, legs } = getSwapLegs(evidenced, pool);
  const settlement = getSwapSettlement(evidenced);
  const settlementNote = settlementNotes[settlement.state];
  const hasOpenLeg = legs.some(({ done }) => !done);
  const isLegDone = (leg: SwapLeg) => legs.some((item) => item.leg === leg && item.done);
  const canRecover = Boolean(cip103Wallet || (snapSession && keyIndex !== undefined));
  useWithdrawalEvidence(
    client,
    swap.inputAllocation,
    'input',
    swap.inputAllocation,
    isLegDone('input') ? undefined : withdrawals.input,
    setWithdrawals,
  );
  useWithdrawalEvidence(
    client,
    swap.inputAllocation,
    'output',
    swap.outputAllocation,
    isLegDone('output') ? undefined : withdrawals.output,
    setWithdrawals,
  );

  // The venue lists only the swaps of the account's verified party. The recovery endpoints use the owner of the listed
  // swap, so the recovery needs no pool grant or onboarding.
  const recovery = useAction(async (leg: SwapLeg) => {
    const session = snapSession;
    const wallet = cip103Wallet;
    if (!session && !wallet) return;
    const attempt = Symbol();
    function updateWithdrawal(progress: WithdrawalProgress) {
      setWithdrawals((current) => {
        const previous = current[leg];
        if (
          previous?.attempt !== attempt ||
          previous.outcome === 'confirmed' ||
          previous.outcome === 'rejected' ||
          (progress.outcome === 'pending' && progress.source === 'wallet' && previous.outcome !== 'signing')
        )
          return current;
        return { ...current, [leg]: progress };
      });
    }
    function markPending(source: Submission, error?: Error) {
      updateWithdrawal({ attempt, outcome: 'pending', source, ...(error && { error }) });
      focusShownElement(heading.current);
    }
    const verifyCurrentWallet = () => {
      const current = connection.getSnapshot();
      if (current.snapSession !== session || current.cip103Wallet !== wallet)
        throw new Error('The wallet connection changed. Try the withdrawal again.');
    };
    setRecovering(leg);
    setWithdrawals((current) => ({ ...current, [leg]: { attempt, outcome: 'signing' } }));
    if (session) {
      if (keyIndex === undefined) return;
      const preparation = await client.swaps.prepareSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      const { signature } = await session.wallet.signSwapRecovery(preparation, shown, leg, shown.partyId, keyIndex);
      verifyCurrentWallet();
      const result = await client.swaps.submitSwapRecovery(preparation, { signature }).catch((cause: unknown) => {
        if (!isRejectedSignature(cause)) markPending('unknown');
        throw cause;
      });
      if (result.outcome === 'expired')
        throw new Error('The withdrawal expired before Canton recorded it. Withdraw the allocation again.');
      if (result.outcome === 'confirmed') {
        updateWithdrawal({ attempt, outcome: 'confirmed' });
        focusShownElement(heading.current);
      } else markPending('venue');
      return;
    }
    if (!wallet) return;
    wallet.reserve?.();
    try {
      const allocation = await client.swaps.loadSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      await approveCip103SwapRecovery(wallet, allocation, shown, leg, shown.partyId, (error) => {
        if (isUserRejection(error)) updateWithdrawal({ attempt, outcome: 'rejected', error });
        else markPending('unknown', error);
      });
    } finally {
      wallet.release?.();
    }
    markPending('wallet');
  });

  return (
    <Card role="group" aria-labelledby={headingId} className="grid min-w-0 gap-4 rounded-3xl p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold">
          {amountIn} for at least {minOut}
        </h3>
        <span className="pool-caption">
          {pool?.name ?? formatShortId(swap.poolId)} · Created{' '}
          <time dateTime={swap.createdAt}>{new Date(swap.createdAt).toLocaleString()}</time>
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
          [
            'Settlement deadline',
            <time key="deadline" dateTime={swap.terms.settlementDeadline}>
              {new Date(swap.terms.settlementDeadline).toLocaleString()}
            </time>,
          ],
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
          const withdrawal = withdrawals[leg];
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
                    disabled={!canRecover || recovery.pending || withdrawal?.outcome === 'pending'}
                    onClick={() => void recovery.perform(leg)}
                  >
                    {recover}
                  </LoadingButton>
                )}
              </span>
              {!done && withdrawal?.outcome === 'pending' && (
                <p className="pool-caption basis-full">
                  {submissionNotes[withdrawal.source]} This list shows the change when Canton records it.
                </p>
              )}
              {!done && withdrawal?.outcome === 'unconfirmed' && (
                <p className="pool-caption basis-full">
                  Canton has not confirmed this withdrawal. Refresh swap activity or request the withdrawal again.
                </p>
              )}
              {!done && (
                <ErrorBanner error={withdrawal?.error} title="Could not withdraw the allocation" size="compact" />
              )}
            </li>
          );
        })}
      </ul>
      {hasOpenLeg && !deadlinePassed && (
        <p className="pool-caption">You can withdraw the open allocations after the settlement deadline.</p>
      )}
      {hasOpenLeg && deadlinePassed && !snapSession && !cip103Wallet && (
        <p className="pool-caption">Connect the wallet for your verified party to withdraw.</p>
      )}
      <ErrorBanner error={recovery.error} title="Could not withdraw the allocation" size="compact" />
    </Card>
  );
}

/**
 * The trader's swap requests, newest first. Recovery needs only the trader's verified party, so it works after the
 * pool access or the onboarding approval ends.
 */
export function SwapActivity({ client }: { client: DexClient }) {
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  const [keyIndexText, setKeyIndexText] = useState('0');
  const { snapSession } = useWalletConnection();
  const { results, search, pending, failure, loadPage } = useRequestPages(client.swaps.listOwnSwapRequests);
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const poolsById = new Map(pools.data?.map((pool) => [pool.poolId, pool]));
  const reportedAtMs = results?.reportedAtMs;
  const getVenueTimeMs = useMemo(
    () => (reportedAtMs === undefined ? Date.now : createVenueClock(reportedAtMs)),
    [reportedAtMs],
  );
  const requiresParty = results?.requiresParty;
  useEffect(() => {
    if (!requiresParty) return;
    const timer = setInterval(() => void loadPage(search), PARTY_CHECK_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [requiresParty, loadPage, search]);

  if (requiresParty && !failure) return <p role="status">Verify your party to see your swaps.</p>;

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
      <div className="flex flex-wrap gap-2">
        <form
          role="search"
          aria-label="Swap activity"
          className="flex min-w-0 flex-1 gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void loadPage(searchInput.trim());
          }}
        >
          <Label className="sr-only" htmlFor={searchId}>
            Search swaps
          </Label>
          <Input
            id={searchId}
            type="search"
            placeholder="Search by request or pool ID"
            className="h-9 w-full min-w-0 text-sm sm:w-56"
            maxLength={SwapListQuery.properties.search.maxLength}
            value={searchInput}
            onChange={(event) => {
              setSearchInput(event.target.value);
            }}
          />
          <Button type="submit" variant="secondary" disabled={pending}>
            Search
          </Button>
        </form>
        <Button type="button" variant="outline" disabled={pending} onClick={() => void loadPage(search)}>
          Refresh
        </Button>
      </div>
      <ErrorBanner error={pools.error} title={poolLoadErrorMessage} size="compact" onRetry={pools.reload} />
      {failure && (
        <ErrorBanner
          error={failure.error}
          title="Could not load swap activity"
          onRetry={() => void loadPage(search, failure.retryCursor)}
        />
      )}
      {pending && !results && <p role="status">Loading swap activity…</p>}
      {results && (
        <p className="pool-caption" aria-live="polite" aria-atomic="true">
          {String(results.items.length)} {results.items.length === 1 ? 'swap' : 'swaps'} loaded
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
      {results?.nextCursor && (
        <Button
          type="button"
          variant="secondary"
          className="self-center"
          disabled={pending}
          onClick={() => void loadPage(search, results.nextCursor)}
        >
          Load more
        </Button>
      )}
    </div>
  );
}
