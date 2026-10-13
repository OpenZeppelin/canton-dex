import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useSignedSubmissions } from '../../app/signedSubmissions';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import { useWalletConnection } from '../../app/walletConnection';
import { venueErrorCode, type Swap, type TokenBalance } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { formatDateTime } from '../../lib/labels';
import { Card, CardHeader } from '../../ui/Card';
import { refusalTitle, refusedBeforeDispatch } from '../liquidity/TicketNotices';
import { lacksPoolAccess } from '../onboarding/progress';
import { walletMessage, type WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { balanceOf, hasPendingSwapOperation, instrumentLabel, signatureLapsed, swapFinished } from './terms';

/** Refusals that require checking whether the existing request was already submitted. */
const CLOSED = new Set(['PREPARATION_EXPIRED', 'DEADLINE_ELAPSED']);

/**
 * Prepared requests that still wait for the trader's signature.
 *
 * A trader can leave before the wallet answers, by a reload or a dismissed
 * prompt. Preparing the same quote on the same terms answers with the
 * preparation that already exists, so Continue signs that request and never
 * creates a second one. The venue closes the signing window before the
 * settlement deadline. A refused preparation is read back before offering a
 * new quote, since another tab may already have submitted it.
 */
export function PendingSwaps({
  swaps: candidates,
  balances,
  signer,
  openPoolIds,
  onClosed,
  onChanged,
  heldRequestId,
}: {
  swaps: readonly Swap[];
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  /** Called when the venue confirms an expired preparation still has an unsigned request. */
  onClosed: (swap: Swap) => void;
  /** Called after each attempt, whatever the venue answered. */
  onChanged: () => void;
  heldRequestId?: string;
}) {
  const titleId = useId();
  const now = useNow(candidates.some((swap) => swap.status === 'PREPARED'));
  const client = useDexClient();
  const { swaps: signed } = useSignedSubmissions();
  const { ready: walletReady } = useWalletConnection();
  const currentWalletReady = useRef(walletReady);
  currentWalletReady.current = walletReady;
  const live = useLive();
  const currentPoolIds = useRef(openPoolIds);
  currentPoolIds.current = openPoolIds;
  const canAct = (poolId: string) => live() && currentPoolIds.current.includes(poolId);
  const [acting, setActing] = useState<string>();
  /** Requests whose signatures left without an answer cannot be signed again. */
  const [unconfirmed, setUnconfirmed] = useState<readonly string[]>([]);
  /** Dispatched requests stay observed after they leave the pending feed. */
  const [observing, setObserving] = useState<readonly string[]>([]);
  useEffect(() => {
    setObserving((seen) => {
      const remaining = seen.filter((id) => !signed.refusals[id]);
      const missing = Object.keys(signed.entries).filter((id) => !remaining.includes(id));
      return remaining.length === seen.length && !missing.length ? seen : [...remaining, ...missing];
    });
    setUnconfirmed((waiting) => {
      const remaining = waiting.filter((id) => !signed.refusals[id]);
      return remaining.length === waiting.length ? waiting : remaining;
    });
  }, [signed.entries, signed.refusals]);
  const [submittedIds, setSubmittedIds] = useState<readonly string[]>([]);
  const observe = (swapId: string) => setObserving((seen) => (seen.includes(swapId) ? seen : [...seen, swapId]));
  const submitted = (swapId: string) => {
    setSubmittedIds((seen) => (seen.includes(swapId) ? seen : [...seen, swapId]));
    observe(swapId);
  };
  // The ticket owns its held request's reads. Keep its ID so observation can
  // resume after the ticket closes, even if confirmation consumed the signature.
  const observedIds = useMemo(
    () =>
      heldRequestId && observing.includes(heldRequestId) ? observing.filter((id) => id !== heldRequestId) : observing,
    [observing, heldRequestId],
  );
  const observed = useAsync(
    (signal) => Promise.all(observedIds.map((swapId) => client.swaps.get(swapId, { signal }))),
    [client, observedIds],
    {
      enabled: observedIds.length > 0,
      pollWhile: (swaps) => swaps.some((swap) => !swapFinished(swap)),
      intervalMs: (swaps) =>
        pollingInterval(
          swaps === undefined ||
            swaps.some(
              (swap) =>
                hasPendingSwapOperation(swap) ||
                (swap.status === 'PREPARED' &&
                  (signed.entries[swap.swapId] !== undefined || unconfirmed.includes(swap.swapId))),
            ),
        ),
      retryInitialError: true,
    },
  );
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const lastObserved = useRef<string | undefined>(undefined);
  useEffect(() => {
    const watched = new Set(observedIds);
    const current = observed.data?.filter((swap) => watched.has(swap.swapId));
    if (!current?.length) return;
    const dispatched = new Set(current.filter((swap) => swap.status !== 'PREPARED').map((swap) => swap.swapId));
    for (const id of dispatched) signed.forget(id);
    setSubmittedIds((seen) => {
      const added = [...dispatched].filter((swapId) => !seen.includes(swapId));
      return added.length ? [...seen, ...added] : seen;
    });
    const finished = new Set(current.filter(swapFinished).map((swap) => swap.swapId));
    setObserving((seen) => {
      const remaining = seen.filter((id) => !finished.has(id));
      return remaining.length === seen.length ? seen : remaining;
    });
    setUnconfirmed((waiting) => {
      const remaining = waiting.filter((swapId) => !dispatched.has(swapId));
      return remaining.length === waiting.length ? waiting : remaining;
    });
    const token = current
      .map((swap) => `${swap.swapId}:${swap.status}:${swap.amountOut ?? ''}:${swap.canWithdraw}`)
      .join('|');
    if (token !== lastObserved.current) {
      lastObserved.current = token;
      changed.current();
    }
  }, [observed.data, observedIds, signed.forget]);
  const swaps = [
    ...new Map(
      [...candidates, ...(observed.data ?? []).filter((swap) => signed.entries[swap.swapId])].map((swap) => [
        swap.swapId,
        swap,
      ]),
    ).values(),
  ].filter(
    (swap) =>
      swap.swapId !== heldRequestId &&
      !CLOSED.has(venueErrorCode(signed.refusals[swap.swapId]) ?? '') &&
      (signed.entries[swap.swapId] || !signatureLapsed(swap, now)) &&
      !submittedIds.includes(swap.swapId) &&
      !observed.data?.some((current) => current.swapId === swap.swapId && current.status !== 'PREPARED'),
  );

  const resume = useAction(async (swap: Swap) => {
    const closed = async (cause: unknown) => {
      if (!CLOSED.has(venueErrorCode(cause) ?? '')) return false;
      const current = await client.swaps.get(swap.swapId);
      if (!canAct(swap.poolId)) return true;
      if (current.status === 'PREPARED' && current.submittedAt === null) onClosed(current);
      else if (current.status !== 'PREPARED') submitted(current.swapId);
      return true;
    };
    if (!canAct(swap.poolId) || !currentWalletReady.current) return;
    const current = await client.swaps.get(swap.swapId);
    if (!canAct(swap.poolId) || !currentWalletReady.current) return;
    if (current.status !== 'PREPARED') {
      submitted(current.swapId);
      return;
    }
    let prepared;
    try {
      prepared = await client.swaps.prepare({
        quoteId: swap.quoteId,
        minOut: swap.minOut,
        settlementDeadline: swap.settlementDeadline,
      });
    } catch (cause) {
      if (await closed(cause)) return;
      throw cause;
    }
    if (!canAct(swap.poolId)) return;
    const inSymbol = instrumentLabel(balances, prepared.terms.inputInstrument);
    const outSymbol = instrumentLabel(balances, prepared.terms.outputInstrument);
    const signature = await signer.sign(prepared, {
      operation: 'Swap',
      tokenSymbol: `${inSymbol} to ${outSymbol}`,
      amount: `${prepared.terms.amountIn} ${inSymbol} for at least ${prepared.terms.minOut} ${outSymbol}`,
      recipient: prepared.terms.poolName,
      sender: prepared.terms.trader,
    });
    if (!canAct(swap.poolId)) return;
    try {
      const result = await signed.send(swap.swapId, swap.poolId, {
        preparationId: prepared.preparationId,
        signature,
      });
      if (result && live() && result.status !== 'PREPARED') submitted(result.swapId);
      return result;
    } catch (cause) {
      if (refusedBeforeDispatch(cause)) signed.refuse(swap.swapId, cause);
      if (await closed(cause)) return;
      if (!refusedBeforeDispatch(cause) && live()) {
        setUnconfirmed((seen) => (seen.includes(swap.swapId) ? seen : [...seen, swap.swapId]));
        observe(swap.swapId);
      }
      throw cause;
    }
  });
  const retry = useAction(async (id: string) => {
    try {
      const result = await signed.retry(id);
      if (result && live() && result.status !== 'PREPARED') submitted(result.swapId);
    } catch (cause) {
      if (!CLOSED.has(venueErrorCode(cause) ?? '')) throw cause;
      const swap =
        observed.data?.find((request) => request.swapId === id) ?? candidates.find((request) => request.swapId === id);
      if (swap && canAct(swap.poolId)) onClosed(swap);
    }
    if (live()) {
      observed.reload();
      onChanged();
    }
  });
  const unsignedRows = new Set(swaps.map((swap) => swap.swapId));
  const missingRows = Object.entries(signed.entries).filter(([id]) => id !== heldRequestId && !unsignedRows.has(id));
  const sent =
    unconfirmed.some((id) => id !== heldRequestId) || Object.keys(signed.entries).some((id) => id !== heldRequestId);

  if (swaps.length === 0 && !sent) return null;
  return (
    <Card className="mb-5">
      <CardHeader title={sent ? 'Pending swaps' : 'Awaiting your signature'} titleId={titleId} />
      <CardContent className="flex flex-col gap-4 p-5">
        {sent ? (
          <Banner variant="warning" title="Sent, outcome unknown" size="compact" dismissible={false}>
            Checking the request. No new signature is needed.
          </Banner>
        ) : null}
        {resume.error && !submittedIds.includes(acting ?? '') && !unconfirmed.includes(acting ?? '') ? (
          <Banner variant="error" title={refusalTitle(resume.error)} size="compact" dismissible={false}>
            {walletMessage(resume.error)}
          </Banner>
        ) : null}
        {sent && observed.error ? (
          <Banner variant="warning" size="compact" dismissible={false}>
            Confirmation could not be read. The request is still being checked.
            <Button variant="ghost" size="sm" onClick={observed.reload}>
              Try again
            </Button>
          </Banner>
        ) : null}
        {retry.error ? (
          <Banner variant="warning" size="compact" dismissible={false}>
            {retry.error.message}
          </Banner>
        ) : null}
        <ul aria-labelledby={titleId} className="flex max-h-80 flex-col gap-4 overflow-y-auto pr-1">
          {swaps.map((swap) => (
            <PendingSwap
              key={swap.swapId}
              swap={swap}
              balances={balances}
              busy={(resume.pending || retry.pending) && acting === swap.swapId}
              disabled={
                resume.pending || retry.pending || (unconfirmed.includes(swap.swapId) && !signed.entries[swap.swapId])
              }
              retry={signed.entries[swap.swapId] !== undefined}
              accessRequired={
                !openPoolIds.includes(swap.poolId) || (lacksPoolAccess(resume.error) && acting === swap.swapId)
              }
              onContinue={async () => {
                setActing(swap.swapId);
                if (signed.entries[swap.swapId]) await retry.perform(swap.swapId);
                else await resume.perform(swap);
                if (live()) onChanged();
              }}
            />
          ))}
          {missingRows.map(([id, entry]) => (
            <li key={id} className="flex items-center justify-between gap-3">
              <span className="text-sm">Signed swap · {entry.poolId}</span>
              <Button
                size="sm"
                loading={entry.pending}
                disabled={resume.pending || retry.pending || !openPoolIds.includes(entry.poolId)}
                onClick={() => void retry.perform(id)}
              >
                Retry submission
              </Button>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function PendingSwap({
  swap,
  balances,
  busy,
  disabled,
  accessRequired,
  onContinue,
  retry,
}: {
  swap: Swap;
  balances: readonly TokenBalance[];
  busy: boolean;
  disabled: boolean;
  accessRequired: boolean;
  onContinue: () => void;
  retry: boolean;
}) {
  const termsId = useId();
  const reasonId = useId();
  const amount = (value: string, instrument: Swap['inputInstrument']) =>
    `${formatExact(value, balanceOf(balances, instrument)?.decimals)} ${instrumentLabel(balances, instrument)}`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-3">
      <div id={termsId} className="min-w-0">
        <p className="font-medium">
          {amount(swap.amountIn, swap.inputInstrument)} for at least {amount(swap.minOut, swap.outputInstrument)}
        </p>
        <p className="text-muted-foreground text-xs">
          {swap.poolName} · Settles by {formatDateTime(swap.settlementDeadline)}
        </p>
      </div>
      {retry ? (
        <Button
          size="sm"
          loading={busy}
          disabled={disabled || accessRequired}
          aria-describedby={termsId}
          onClick={onContinue}
        >
          Retry submission
        </Button>
      ) : (
        <WalletAction
          size="sm"
          aria-label={`Connect wallet to continue the swap in ${swap.poolName}`}
          disabled={disabled}
        >
          <Button
            size="sm"
            loading={busy}
            disabled={disabled || accessRequired}
            aria-describedby={accessRequired ? `${termsId} ${reasonId}` : termsId}
            onClick={onContinue}
          >
            Continue
          </Button>
        </WalletAction>
      )}
      {accessRequired ? (
        <span id={reasonId} className="basis-full text-right text-muted-foreground text-xs">
          Pool access is required.
        </span>
      ) : null}
    </li>
  );
}
