import type { DexClient, PoolSummary, SwapRequest } from '@canton-dex/client';
import { approveCip103SwapRecovery } from '@canton-dex/client/wallets';
import { SwapListQuery } from '@canton-dex/shared';
import { Badge, Button, Card, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { DefinitionList } from './DefinitionList';
import {
  formatShortId,
  getSwapLegs,
  isRejectedSignature,
  parseSnapKeyIndex,
  poolLoadErrorMessage,
  type SwapLeg,
} from './helpers';
import { useRequestPages } from './useRequestPages';
import { SnapKeyIndexField } from './SnapKeyIndexField';
import { useTimeReached } from './useTimeReached';
import './pools.css';

const RECOVERY_CHECK_INTERVAL_MS = 2_000;
const MAX_RECOVERY_CHECKS = 15;

/**
 * Where the withdrawal of a leg went: the CIP-0103 wallet submitted it, the venue received the Snap signature, or the
 * answer never came back.
 */
type Submission = 'wallet' | 'venue' | 'unknown';

const submissionNotes: Record<Submission, string> = {
  wallet: 'Your wallet submitted the withdrawal.',
  venue: 'The venue received your signed withdrawal.',
  unknown: 'Your signed withdrawal may have reached Canton.',
};

/** One swap request with the ledger evidence of each allocation, and its withdrawal after the deadline. */
function SwapActivityItem({
  client,
  swap,
  pool,
  search,
  cursor,
  keyIndex,
}: {
  client: DexClient;
  swap: SwapRequest;
  pool: PoolSummary | undefined;
  search: string;
  cursor: string | undefined;
  /** The Snap key index, or undefined while the trader's entry is not a valid index. */
  keyIndex: number | undefined;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { connection, snapSession, cip103Wallet } = useWalletConnection();
  // The allocations open strictly after the deadline.
  const deadlinePassed = useTimeReached(Date.parse(swap.terms.settlementDeadline) + 1);
  const [submitted, setSubmitted] = useState<Partial<Record<SwapLeg, Submission>>>({});
  const [checking, setChecking] = useState(false);
  const [observed, setObserved] = useState<SwapRequest>();
  const [recovering, setRecovering] = useState<SwapLeg>();
  const { amountIn, minOut, legs } = getSwapLegs(
    {
      ...swap,
      inputReturned: swap.inputReturned || observed?.inputReturned === true,
      outputReleased: swap.outputReleased || observed?.outputReleased === true,
    },
    pool,
  );
  const hasOpenLeg = legs.some(({ done }) => !done);
  const awaitingEvidence = legs.some(({ leg, done }) => !done && submitted[leg]);
  const canRecover = Boolean(cip103Wallet || (snapSession && keyIndex !== undefined));
  const inputAllocation = swap.inputAllocation;

  useEffect(() => {
    if (!checking || !awaitingEvidence) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let checks = 0;
    async function checkWithdrawal() {
      const page = await client.swaps
        .listOwnSwapRequests({
          ...(cursor && { cursor }),
          ...(search && { search }),
          signal: controller.signal,
        })
        .catch(() => undefined);
      if (controller.signal.aborted) return;
      const row = page?.items.find((item) => item.inputAllocation === inputAllocation);
      if (row) setObserved(row);
      if (++checks < MAX_RECOVERY_CHECKS) timer = setTimeout(() => void checkWithdrawal(), RECOVERY_CHECK_INTERVAL_MS);
      else setChecking(false);
    }
    void checkWithdrawal();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [awaitingEvidence, checking, client, cursor, inputAllocation, search, submitted]);

  function markSubmitted(leg: SwapLeg, submission: Submission) {
    setSubmitted((current) => ({ ...current, [leg]: submission }));
    setChecking(true);
    heading.current?.focus();
  }

  // The venue lists only the swaps of the account's verified party. The recovery endpoints use the owner of the listed
  // swap, so the recovery needs no pool grant or onboarding.
  const recovery = useAction(async (leg: SwapLeg) => {
    const session = snapSession;
    const wallet = cip103Wallet;
    if (!session && !wallet) return;
    const verifyCurrentWallet = () => {
      const current = connection.getSnapshot();
      if (current.snapSession !== session || current.cip103Wallet !== wallet)
        throw new Error('The wallet connection changed. Try the withdrawal again.');
    };
    setRecovering(leg);
    if (session) {
      if (keyIndex === undefined) return;
      const preparation = await client.swaps.prepareSnapSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      const { signature } = await session.wallet.signSwapRecovery(preparation, swap, leg, swap.partyId, keyIndex);
      verifyCurrentWallet();
      const result = await client.swaps.submitSnapSwapRecovery(preparation, { signature }).catch((cause: unknown) => {
        if (!isRejectedSignature(cause)) markSubmitted(leg, 'unknown');
        throw cause;
      });
      if (result.outcome === 'expired')
        throw new Error('The withdrawal expired before Canton recorded it. Withdraw the allocation again.');
      markSubmitted(leg, 'venue');
      return;
    }
    if (!wallet) return;
    wallet.reserve?.();
    try {
      const allocation = await client.swaps.loadSwapRecovery(swap.inputAllocation, leg);
      verifyCurrentWallet();
      await approveCip103SwapRecovery(wallet, allocation, swap, leg, swap.partyId);
    } finally {
      wallet.release?.();
    }
    markSubmitted(leg, 'wallet');
  });

  return (
    <Card role="group" aria-labelledby={headingId} className="grid min-w-0 gap-4 rounded-3xl p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold">
          {amountIn} for at least {minOut}
        </h2>
        <span className="pool-caption">
          {pool?.name ?? formatShortId(swap.poolId)} · Created{' '}
          <time dateTime={swap.createdAt}>{new Date(swap.createdAt).toLocaleString()}</time>
        </span>
      </div>
      <DefinitionList
        rows={[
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
      <ul aria-label="Allocations" className="grid gap-3">
        {legs.map(({ leg, name, allocation, done, state, recover }) => (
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
                  disabled={!canRecover || recovery.pending || (checking && submitted[leg] !== undefined)}
                  onClick={() => void recovery.perform(leg)}
                >
                  {recover}
                </LoadingButton>
              )}
            </span>
            {!done && submitted[leg] && (
              <p className="pool-caption basis-full">
                {checking
                  ? `${submissionNotes[submitted[leg]]} This list shows the change when Canton records it.`
                  : 'Canton has not confirmed this withdrawal. Refresh swap activity or request the withdrawal again.'}
              </p>
            )}
          </li>
        ))}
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
  const heading = useRef<HTMLHeadingElement>(null);
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  const [keyIndexText, setKeyIndexText] = useState('0');
  const { snapSession } = useWalletConnection();
  const { results, search, pending, failure, loadPage } = useRequestPages(client.swaps.listOwnSwapRequests);
  const pools = useAsync((signal) => client.pools.listPools({ signal }));
  const poolsById = new Map(pools.data?.map((pool) => [pool.poolId, pool]));

  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <section className="flex flex-col gap-6">
      <div className="grid gap-2">
        <h1 ref={heading} tabIndex={-1}>
          Swap activity
        </h1>
        <p className="text-muted-foreground text-sm">
          Each swap locks the tokens you pay and authorizes receipt of the other token. After the settlement deadline,
          you can withdraw each allocation that is still open, also without pool access.
        </p>
      </div>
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
          {results.items.map((swap, index) => (
            <li key={swap.inputAllocation}>
              <SwapActivityItem
                client={client}
                swap={swap}
                pool={poolsById.get(swap.poolId)}
                search={search}
                cursor={results.items[index - 1]?.inputAllocation}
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
    </section>
  );
}
