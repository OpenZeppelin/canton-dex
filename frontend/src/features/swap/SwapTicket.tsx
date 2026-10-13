import { newestRequest } from '../../lib/requestSnapshot';
import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useSignedSubmissions } from '../../app/signedSubmissions';
import { useWalletConnection } from '../../app/walletConnection';
import { useAction, useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import { MAX_SLIPPAGE_BPS, venueErrorCode } from '../../lib/api/types';
import type {
  PoolDetail,
  PoolPause,
  PoolSummary,
  Swap,
  SwapDirection,
  SwapPreparationRecord,
  SwapQuoteRecord,
  TokenBalances,
} from '../../lib/api/types';
import { formatDecimal, formatExact } from '../../lib/decimal';
import { formatCountdown, formatDateTime, formatFeeBps, swapStatusLabels, swapStatusTones } from '../../lib/labels';
import { Mono } from '../../ui/Mono';
import { Card, DataList } from '../../ui/Card';
import { StatusBadge } from '../../ui/Badge';
import { Disclosure } from '../../ui/Disclosure';
import { SelectControl, TextControl } from '../../ui/Field';
import { DEFAULT_SLIPPAGE_BPS, SlippageSettings } from '../../ui/SlippageSettings';
import { ErrorState, Loading } from '../../ui/States';
import { TokenLogo } from '../../ui/TokenLogo';
import { refusalTitle, refusedBeforeDispatch } from '../liquidity/TicketNotices';
import { lacksPoolAccess } from '../onboarding/progress';
import { PoolStatus } from '../pools/PoolStatus';
import { SigningWindowExpired, walletMessage, type WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import {
  amountFormatHelp,
  amountProblem,
  balanceOf,
  hasPendingSwapOperation,
  instrumentLabel,
  sidesOf,
  slippageProblem,
  swapFinished,
} from './terms';
import { SwapProgress, type SwapWalletPhase } from './SwapProgress';
import './swap.css';

/** The terms of an earlier request whose signing window closed. */
export interface SwapDraft {
  direction: SwapDirection;
  amountIn: string;
}

/**
 * One swap, from a price to a signed request.
 *
 * The venue prices it, the trader's wallet signs the terms, and the venue
 * submits the transaction unchanged. Nothing here computes an output, and the
 * acknowledgement says the request is queued, because that is all it is: the
 * pool settles it later, in a batch, at the reserves that hold then.
 */
export function SwapTicket({
  pools,
  accessUnavailable,
  pool,
  pause,
  poolId,
  onPoolId,
  balances,
  signer,
  onDispatched,
  unresolvedSwapId,
  swaps,
  onSubmitted,
  onViewActivity,
  draft,
  onQuoteId,
  onRequestId,
}: {
  pools: readonly PoolSummary[];
  accessUnavailable: boolean;
  /** The selected pool's own terms. Absent while they are being read. */
  pool: AsyncResult<PoolDetail>;
  /** The selected pool's pause, from the catalogue the desk keeps reading. */
  pause: PoolPause;
  poolId: string;
  onPoolId: (poolId: string) => void;
  balances: AsyncResult<TokenBalances>;
  signer: WalletSigner;
  /**
   * Called once a request is the venue's to report on: when a signature has
   * left, or when the venue says an earlier one already exists. The id is
   * absent where only the venue knows it.
   */
  onDispatched: (swapId: string | undefined) => void;
  /** A request of this trader's that was sent and is not yet accounted for. */
  unresolvedSwapId: string | undefined;
  swaps: readonly Swap[] | undefined;
  onSubmitted: (swap: Swap) => void;
  onViewActivity?: (requestId?: string) => void;
  /**
   * Fills the form with the terms of a request that can no longer be signed.
   * Nothing is quoted until the trader asks, because a quote is a new price.
   */
  draft?: SwapDraft;
  /** Reports the quote this ticket holds, whose request is this ticket's to sign. */
  onQuoteId?: (quoteId: string | undefined) => void;
  onRequestId?: (requestId: string | undefined) => void;
}) {
  const client = useDexClient();
  const { swaps: signed } = useSignedSubmissions();
  const { ready: walletReady } = useWalletConnection();
  const live = useLive();
  const accessBlocked = useRef(accessUnavailable);
  accessBlocked.current = accessUnavailable;
  const [direction, setDirection] = useState<SwapDirection>(draft?.direction ?? 'BaseToQuote');
  const [amountIn, setAmountIn] = useState(draft?.amountIn ?? '');
  /** True while the form holds a closed request's terms and has no quote of its own yet. */
  const [requoting, setRequoting] = useState(draft !== undefined);
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const [touched, setTouched] = useState(false);
  const [quote, setQuote] = useState<SwapQuoteRecord>();
  const [submitted, setSubmitted] = useState<Swap>();
  // A submitted request keeps its quote here until the venue's lists catch up.
  const heldQuoteId = (quote ?? submitted)?.quoteId;
  const reportQuoteId = useRef(onQuoteId);
  reportQuoteId.current = onQuoteId;
  useEffect(() => {
    reportQuoteId.current?.(heldQuoteId);
  }, [heldQuoteId]);
  useEffect(() => () => reportQuoteId.current?.(undefined), []);
  const [preparation, setPreparation] = useState<SwapPreparationRecord>();
  const [walletPhase, setWalletPhase] = useState<SwapWalletPhase>('preparing');
  // Any edit severs this link, even when it restores the same value.
  const [sentRequestId, setSentRequestId] = useState<string | undefined>(() =>
    Object.keys(signed.entries).find((id) => signed.entries[id]?.poolId === poolId),
  );
  useEffect(() => {
    onRequestId?.(sentRequestId);
    return () => onRequestId?.(undefined);
  }, [sentRequestId, onRequestId]);
  const awaitingSubmission = Object.values(signed.entries).some((entry) => entry.poolId === poolId);
  /** True once the venue has refused to prepare this quote again. */
  const [stale, setStale] = useState(false);
  // The desk observes dispatched requests and reports whether one is still unaccounted for.
  const unresolved = unresolvedSwapId;
  const visibleRequest = swaps?.find((swap) => swap.swapId === sentRequestId);
  // Keep observing this request even if an older activity page reappears.
  const sentRequest = useAsync((signal) => client.swaps.get(sentRequestId!, { signal }), [client, sentRequestId], {
    enabled: sentRequestId !== undefined,
    pollWhile: (swap) => !swapFinished(swap),
    intervalMs: (swap) =>
      pollingInterval(swap === undefined || swap.status === 'PREPARED' || hasPendingSwapOperation(swap)),
    retryInitialError: true,
  });

  const held = balances.data?.balances ?? [];
  const sides = pool.data ? sidesOf(pool.data, direction) : undefined;
  const inSymbol = sides ? instrumentLabel(held, sides.input) : '';
  const outSymbol = sides ? instrumentLabel(held, sides.output) : '';
  const inputBalance = sides ? balanceOf(held, sides.input) : undefined;

  const requestQuote = useAction(
    () =>
      client.swaps.quote({
        poolId,
        direction,
        amountIn: amountIn.trim(),
        slippageBps: Number(slippageBps.trim()),
      }),
    { observe: false },
  );

  /**
   * Prepare, sign and submit, in that order.
   *
   * Preparing the same quote on the same terms answers with the preparation
   * that already exists, so a dismissed wallet prompt is retried from here
   * without a second request ever being created.
   *
   * Once the signature has left, the request exists whatever this browser
   * hears back. A lost reply is an unknown outcome, not a failure: it is
   * handed up for recovery rather than offered as something to sign again.
   */
  const requestSwap = useAction(async (approved: SwapQuoteRecord) => {
    if (accessBlocked.current || !walletReady) return;
    setPreparation(undefined);
    setWalletPhase('preparing');
    let prepared;
    try {
      prepared = await client.swaps.prepare({
        quoteId: approved.quoteId,
        minOut: approved.minOut,
        settlementDeadline: approved.settlementDeadline,
      });
    } catch (cause) {
      // The venue still holds an earlier preparation for this quote whose
      // signing window has closed. The request it belongs to may already be on
      // the ledger, so it is read back rather than replaced.
      if (venueErrorCode(cause) === 'PREPARATION_EXPIRED') {
        setStale(true);
        onDispatched(undefined);
      }
      throw cause;
    }
    if (!live() || accessBlocked.current) return;
    setPreparation(prepared);
    setWalletPhase('signing');
    let signature;
    try {
      signature = await signer.sign(prepared, {
        operation: 'Swap',
        tokenSymbol: `${inSymbol} to ${outSymbol}`,
        amount: `${prepared.terms.amountIn} ${inSymbol} for at least ${prepared.terms.minOut} ${outSymbol}`,
        recipient: prepared.terms.poolName,
        sender: prepared.terms.trader,
      });
    } catch (cause) {
      if (cause instanceof SigningWindowExpired && live()) {
        setQuote(undefined);
        setPreparation(undefined);
        setRequoting(true);
      }
      throw cause;
    }
    if (!live() || accessBlocked.current) return;
    setSentRequestId(prepared.swapId);
    setWalletPhase('submitting');
    try {
      return await signed.send(prepared.swapId, poolId, {
        preparationId: prepared.preparationId,
        signature,
      });
    } catch (cause) {
      if (refusedBeforeDispatch(cause)) {
        signed.refuse(prepared.swapId, cause);
        setSentRequestId(undefined);
        const code = venueErrorCode(cause);
        if (code === 'PREPARATION_EXPIRED' || code === 'DEADLINE_ELAPSED') {
          setQuote(undefined);
          setPreparation(undefined);
          setRequoting(true);
        }
      } else onDispatched(prepared.swapId);
      throw cause;
    }
  });

  const retry = useAction(async () => {
    if (!sentRequestId || accessBlocked.current) return;
    const result = await signed.retry(sentRequestId);
    if (result && live()) {
      setSubmitted(result);
      setQuote(undefined);
      onSubmitted(result);
      sentRequest.reload();
    }
  });
  const observedRequest = newestRequest(
    submitted,
    sentRequest.data?.swapId === sentRequestId ? sentRequest.data : undefined,
    visibleRequest,
  );
  useEffect(() => {
    if (!live() || !observedRequest || observedRequest.status === 'PREPARED') return;
    signed.forget(observedRequest.swapId);
    if (observedRequest.swapId === unresolvedSwapId) onDispatched(undefined);
  }, [observedRequest, signed.forget, unresolvedSwapId, onDispatched, live]);

  useEffect(() => {
    const request = observedRequest;
    if (
      !sentRequestId ||
      request?.swapId !== sentRequestId ||
      request.poolId !== poolId ||
      request.status !== 'SETTLED' ||
      requestQuote.pending ||
      requestSwap.pending ||
      retry.pending
    )
      return;
    setSentRequestId(undefined);
    setAmountIn('');
    setTouched(false);
    setQuote(undefined);
    setSubmitted(undefined);
    setPreparation(undefined);
    setStale(false);
    requestQuote.clearError();
    requestSwap.clearError();
    if (!visibleRequest) balances.reload();
  }, [
    observedRequest,
    visibleRequest,
    sentRequest.data,
    sentRequestId,
    poolId,
    requestQuote.pending,
    requestSwap.pending,
    retry.pending,
    requestQuote.clearError,
    requestSwap.clearError,
    balances.reload,
  ]);

  /** Any change to the terms retires the price the venue gave for the old ones. */
  const [submissionRefusal, setSubmissionRefusal] = useState<Error>();
  const restoredRefusal = sentRequestId ? signed.refusals[sentRequestId] : undefined;
  useEffect(() => {
    if (!restoredRefusal) return;
    setSentRequestId(undefined);
    setQuote(undefined);
    setSubmitted(undefined);
    setPreparation(undefined);
    setStale(false);
    setSubmissionRefusal(restoredRefusal);
    const code = venueErrorCode(restoredRefusal);
    setRequoting(code === 'PREPARATION_EXPIRED' || code === 'DEADLINE_ELAPSED');
    requestSwap.clearError();
    if (unresolvedSwapId === sentRequestId) onDispatched(undefined);
  }, [restoredRefusal, unresolvedSwapId, sentRequestId, onDispatched, requestSwap.clearError]);

  function retireQuote() {
    setSubmissionRefusal(undefined);
    setRequoting(false);
    setSentRequestId(undefined);
    setQuote(undefined);
    setSubmitted(undefined);
    setPreparation(undefined);
    setStale(false);
    requestQuote.clearError();
    requestSwap.clearError();
  }

  const now = useNow(quote !== undefined);
  const expired = quote !== undefined && Date.parse(quote.quoteExpiresAt) <= now;

  const amountError = amountProblem(amountIn, inputBalance, inSymbol || 'this token');
  const slippageError = slippageProblem(slippageBps, MAX_SLIPPAGE_BPS);
  const busy =
    requestQuote.pending ||
    requestSwap.pending ||
    retry.pending ||
    (sentRequestId !== undefined && signed.entries[sentRequestId]?.pending === true);

  const tracked = observedRequest ?? swaps?.find((swap) => swap.swapId === unresolved);
  const receiptTerms = tracked ?? preparation?.terms ?? quote;
  const receiptInputSymbol = receiptTerms ? instrumentLabel(held, receiptTerms.inputInstrument) : inSymbol;
  const receiptOutputSymbol = receiptTerms ? instrumentLabel(held, receiptTerms.outputInstrument) : outSymbol;
  const confirmationPending =
    unresolved !== undefined ||
    !tracked ||
    tracked.status === 'PREPARED' ||
    tracked.status === 'SUBMITTING' ||
    tracked.status === 'UNRESOLVED';
  const tracking =
    !requestSwap.pending && (submitted !== undefined || unresolved !== undefined || sentRequestId !== undefined);
  const stage = requestSwap.pending ? 2 : tracking ? 3 : quote ? 1 : 0;
  const ticketRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusedDraft = useRef<SwapDraft | undefined>(undefined);
  const previousStage = useRef(stage);
  useEffect(() => {
    const previous = previousStage.current;
    previousStage.current = stage;
    if (previous === stage || (previous === 1 && stage === 0)) return;
    const returningToDraft = previous === 3 && stage === 0;
    if (
      returningToDraft &&
      document.activeElement !== document.body &&
      !ticketRef.current?.contains(document.activeElement)
    )
      return;
    headingRef.current?.focus({ preventScroll: returningToDraft });
  }, [stage]);
  useEffect(() => {
    const title = headingRef.current;
    if (
      !draft ||
      focusedDraft.current === draft ||
      pool.loading ||
      pool.data?.poolId !== poolId ||
      !title ||
      title.closest('[hidden], [inert], [aria-hidden="true"]')
    )
      return;
    title.focus({ preventScroll: true });
    focusedDraft.current = draft;
  }, [draft, pool.loading, pool.data?.poolId, poolId]);
  const heading = requestSwap.pending
    ? walletPhase === 'preparing'
      ? 'Preparing your request'
      : walletPhase === 'signing'
        ? 'Confirm in your wallet'
        : 'Submitting your request'
    : tracking
      ? 'Your swap request'
      : quote
        ? 'Review swap'
        : 'Swap';
  const blocked =
    accessUnavailable ||
    stale ||
    unresolved !== undefined ||
    pause.paused ||
    lacksPoolAccess(requestQuote.error) ||
    lacksPoolAccess(requestSwap.error);

  async function getQuote() {
    if (!walletReady || awaitingSubmission) return;
    setTouched(true);
    if (amountError || slippageError || accessBlocked.current) return;
    const result = await requestQuote.perform();
    if (!result) return;
    requestSwap.clearError();
    setSubmissionRefusal(undefined);
    setRequoting(false);
    setStale(false);
    setSubmitted(undefined);
    setQuote(result);
  }

  if (pool.loading && !pool.data) return <Loading label="Loading the pool" />;

  return (
    <div className="dx-swap-flow">
      <SwapProgress
        stage={stage}
        status={tracked?.status}
        walletPhase={requestSwap.pending ? walletPhase : undefined}
      />
      <Card ref={ticketRef} className="dx-swap-ticket">
        <div className={`dx-swap-heading${stage === 0 ? ' dx-swap-pool-heading' : ''}`}>
          <div>
            <h2 ref={headingRef} tabIndex={-1}>
              {heading}
            </h2>
            {stage === 0 ? (
              <SelectControl
                label="Pool"
                hideLabel
                controlClassName="dx-swap-pool-picker"
                value={poolId}
                disabled={busy}
                onValueChange={(next) => {
                  retireQuote();
                  onPoolId(next);
                }}
                options={pools.map((candidate) => ({
                  value: candidate.poolId,
                  label: candidate.name,
                }))}
              />
            ) : stage === 3 && !receiptTerms ? null : (
              <p>{receiptTerms?.poolName ?? pool.data?.name ?? poolId}</p>
            )}
          </div>
          {stage < 2 ? (
            <SlippageSettings
              value={slippageBps}
              disabled={busy}
              error={touched ? slippageError : undefined}
              onChange={(value) => {
                retireQuote();
                setSlippageBps(value);
              }}
            />
          ) : null}
        </div>
        <CardContent className="dx-swap-content">
          {submissionRefusal && !requoting ? (
            <Banner variant="error" title={refusalTitle(submissionRefusal)} size="compact" dismissible={false}>
              {submissionRefusal.message}
            </Banner>
          ) : null}
          {pool.error && !pool.data ? <ErrorState error={pool.error} onRetry={pool.reload} /> : null}
          <PoolStatus pause={pause} noun="swaps" />
          {requoting && stage === 0 ? (
            <Banner
              variant="info"
              title={refusalTitle(submissionRefusal ?? requestSwap.error) ?? 'Signing window closed'}
              size="compact"
              dismissible={false}
            >
              Nothing was sent. Get a new quote to continue with the same amount.
            </Banner>
          ) : null}

          {stage < 2 ? (
            <>
              <div className="dx-swap-amounts">
                <div className="dx-swap-amount-panel">
                  <div className="dx-swap-amount-caption">
                    <span>You pay</span>
                    {inputBalance ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="dx-swap-max"
                        disabled={busy}
                        onClick={() => {
                          retireQuote();
                          setAmountIn(inputBalance.available);
                        }}
                      >
                        Max
                      </Button>
                    ) : null}
                  </div>
                  <div className="dx-swap-amount-main">
                    <TextControl
                      label={`Amount in${inSymbol ? ` (${inSymbol})` : ''}`}
                      hideLabel
                      value={amountIn}
                      inputMode="decimal"
                      placeholder="0.00"
                      controlClassName="dx-swap-amount-input"
                      disabled={busy}
                      hint={<span className="sr-only">{amountFormatHelp(inputBalance?.decimals)}</span>}
                      error={touched ? amountError : undefined}
                      onChange={(event) => {
                        retireQuote();
                        setAmountIn(event.target.value);
                      }}
                    />
                    <TokenPillLabel symbol={inSymbol} />
                  </div>
                  {inputBalance ? (
                    <p className="dx-swap-balance">
                      {`${formatExact(inputBalance.available, inputBalance.decimals)} ${inputBalance.symbol} available`}
                    </p>
                  ) : null}
                </div>
                <div className="dx-swap-direction">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    disabled={busy}
                    className="dx-swap-direction-button"
                    aria-label={`Swap direction to ${outSymbol || 'the other side'} for ${inSymbol || 'this one'}`}
                    onClick={() => {
                      retireQuote();
                      setDirection((current) => (current === 'BaseToQuote' ? 'QuoteToBase' : 'BaseToQuote'));
                    }}
                  >
                    <span aria-hidden="true">↓</span>
                  </Button>
                </div>
                <div className="dx-swap-amount-panel">
                  <div className="dx-swap-amount-caption">
                    <span>You receive</span>
                    <span>{quote ? 'Estimated' : 'Get a quote to see the output'}</span>
                  </div>
                  <div className="dx-swap-amount-main">
                    <span className={`dx-swap-output ${quote ? '' : 'text-muted-foreground'}`}>
                      {quote ? formatExact(quote.expectedOut) : '0.00'}
                    </span>
                    <TokenPillLabel symbol={outSymbol} />
                  </div>
                </div>
              </div>
              {touched && slippageError ? (
                <p className="text-destructive text-xs" role="status">
                  {slippageError}
                </p>
              ) : null}
              {requestQuote.error ? (
                <Banner variant="error" size="compact" dismissible={false}>
                  {requestQuote.error.message}
                </Banner>
              ) : null}
              {quote ? (
                <>
                  <QuotedTerms
                    quote={quote}
                    inSymbol={inSymbol}
                    outSymbol={outSymbol}
                    expired={expired}
                    now={now}
                    blocked={blocked || requestQuote.pending}
                    pending={requestSwap.pending}
                    error={unresolved || stale ? undefined : requestSwap.error}
                    onRequest={async () => {
                      const swap = await requestSwap.perform(quote);
                      if (!swap) return;
                      setQuote(undefined);
                      setSubmitted(swap);
                      onSubmitted(swap);
                    }}
                  />
                  <Button
                    className={expired ? 'dx-swap-primary' : 'dx-swap-secondary-action'}
                    variant={expired ? 'default' : 'ghost'}
                    loading={requestQuote.pending}
                    disabled={busy || pause.paused || accessUnavailable || !walletReady}
                    onClick={getQuote}
                  >
                    Refresh quote
                  </Button>
                </>
              ) : (
                <>
                  <div className="dx-swap-quote-line">
                    <span>Venue quote</span>
                    <span>{pool.data ? `Fee ${formatFeeBps(pool.data.settings.feeBps)}` : ''}</span>
                  </div>
                  <WalletAction
                    className="dx-swap-primary"
                    aria-label="Connect wallet to request a quote"
                    disabled={busy}
                  >
                    <Button
                      className="dx-swap-primary"
                      loading={requestQuote.pending}
                      disabled={busy || awaitingSubmission || pools.length === 0 || pause.paused || accessUnavailable}
                      onClick={getQuote}
                    >
                      Get a quote
                    </Button>
                  </WalletAction>
                </>
              )}
            </>
          ) : stage === 2 ? (
            <div className="dx-swap-stage" aria-live="polite">
              <div className="dx-swap-wallet-mark" aria-hidden="true">
                <svg
                  viewBox="0 0 24 24"
                  width="34"
                  height="34"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="6" width="18" height="14" rx="3" />
                  <path d="M4 6V4a1 1 0 0 1 1-1h13v3m3 5h-5v5h5m-3-2.5h.01" strokeLinecap="round" />
                </svg>
              </div>
              {preparation ? (
                <div className="dx-swap-review-details">
                  <DataList
                    variant="summary"
                    items={[
                      {
                        label: 'You pay',
                        value: `${formatExact(preparation.terms.amountIn)} ${inSymbol}`,
                      },
                      {
                        label: 'Minimum output',
                        value: `${formatExact(preparation.terms.minOut)} ${outSymbol}`,
                      },
                      {
                        label: 'Fee',
                        value: `${formatDecimal(preparation.terms.feeAmount, { maxFractionDigits: 14 })} ${inSymbol}`,
                      },
                      {
                        label: 'Settles by',
                        value: formatDateTime(preparation.terms.settlementDeadline),
                      },
                      {
                        label: 'Sign before',
                        value: formatDateTime(preparation.expiresAt),
                      },
                    ]}
                  />
                </div>
              ) : quote ? (
                <div className="dx-swap-review-details">
                  <QuoteDetails quote={quote} inSymbol={inSymbol} outSymbol={outSymbol} expired={expired} now={now} />
                </div>
              ) : null}
            </div>
          ) : (
            <div className="dx-swap-stage">
              <div className="dx-swap-receipt-hero">
                {tracked && tracked.status !== 'PREPARED' ? (
                  <StatusBadge
                    tone={swapStatusTones[tracked.status]}
                    label={swapStatusLabels[tracked.status]}
                    dot={!swapFinished(tracked)}
                  />
                ) : (
                  <StatusBadge tone="warning" dot label="Checking confirmation" />
                )}
                {receiptTerms ? (
                  <h3>
                    {formatExact(receiptTerms.amountIn)} {receiptInputSymbol}
                    <span>→ {receiptOutputSymbol}</span>
                  </h3>
                ) : (
                  <h3>Signed request</h3>
                )}
              </div>
              {receiptTerms ? (
                <div className="dx-swap-review-details">
                  <DataList
                    variant="summary"
                    items={[
                      {
                        label: 'Minimum output',
                        value: `${formatExact(receiptTerms.minOut)} ${receiptOutputSymbol}`,
                      },
                      {
                        label: 'Settles by',
                        value: formatDateTime(receiptTerms.settlementDeadline),
                      },
                      ...(tracked?.amountOut == null
                        ? []
                        : [
                            {
                              label: 'Paid out',
                              value: `${formatExact(tracked.amountOut)} ${receiptOutputSymbol}`,
                            },
                          ]),
                    ]}
                  />
                </div>
              ) : null}
              <Disclosure summary="Request ID">
                <Mono>{tracked?.swapId ?? unresolved ?? sentRequestId}</Mono>
              </Disclosure>
              {unresolved ? (
                <Banner variant="warning" title="Sent, outcome unknown" size="compact" dismissible={false}>
                  Checking the existing request.
                </Banner>
              ) : null}
              {sentRequest.error ? (
                <Banner variant="warning" size="compact" dismissible={false}>
                  Confirmation is taking longer. Your request is still being checked.
                </Banner>
              ) : null}
              {sentRequestId && signed.entries[sentRequestId] ? (
                <>
                  {retry.error ? (
                    <Banner variant="warning" size="compact" dismissible={false}>
                      {retry.error.message}
                    </Banner>
                  ) : null}
                  <Button
                    loading={retry.pending || signed.entries[sentRequestId]?.pending}
                    disabled={busy || accessUnavailable}
                    onClick={() => void retry.perform()}
                  >
                    Retry submission
                  </Button>
                </>
              ) : null}
              {onViewActivity ? (
                <Button
                  className="dx-swap-primary"
                  onClick={() => onViewActivity(tracked?.swapId ?? sentRequestId ?? unresolved)}
                >
                  View activity
                </Button>
              ) : null}
              <Button
                variant={onViewActivity ? 'ghost' : 'secondary'}
                className="dx-swap-secondary-action"
                disabled={confirmationPending}
                onClick={() => {
                  retireQuote();
                  setAmountIn('');
                  setTouched(false);
                }}
              >
                New swap
              </Button>
            </div>
          )}
          {stale ? (
            <Banner variant="warning" title="This quote already has a request" size="compact" dismissible={false}>
              The existing request is being checked.
            </Banner>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}

function QuotedTerms({
  quote,
  inSymbol,
  outSymbol,
  expired,
  now,
  blocked,
  pending,
  error,
  onRequest,
}: {
  quote: SwapQuoteRecord;
  inSymbol: string;
  outSymbol: string;
  expired: boolean;
  now: number;
  /** True while an earlier request from this quote is unresolved, the pool is paused, or the venue refused its pool access. */
  blocked: boolean;
  pending: boolean;
  error: Error | undefined;
  onRequest: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="dx-swap-review-details">
        <QuoteDetails quote={quote} inSymbol={inSymbol} outSymbol={outSymbol} expired={expired} now={now} />
      </div>

      {error ? (
        <Banner variant="error" title={refusalTitle(error)} size="compact" dismissible={false}>
          {walletMessage(error)}
        </Banner>
      ) : null}

      <WalletAction className="dx-swap-primary" aria-label="Connect wallet to request a swap" disabled={pending}>
        <Button
          className="dx-swap-primary"
          variant={expired ? 'outline' : 'default'}
          loading={pending}
          disabled={expired || blocked}
          onClick={onRequest}
        >
          Request swap
        </Button>
      </WalletAction>
    </div>
  );
}

function QuoteDetails({
  quote,
  inSymbol,
  outSymbol,
  expired,
  now,
}: {
  quote: SwapQuoteRecord;
  inSymbol: string;
  outSymbol: string;
  expired: boolean;
  now: number;
}) {
  return (
    <DataList
      variant="summary"
      items={[
        {
          label: 'Expected output',
          value: (
            <span>
              {formatExact(quote.expectedOut)} {outSymbol}
            </span>
          ),
        },
        {
          label: 'Minimum output',
          value: (
            <span>
              {formatExact(quote.minOut)} {outSymbol} · {quote.slippageBps} bps
            </span>
          ),
        },
        {
          label: 'Fee',
          value: (
            // The venue reports the fee at a finer precision than an amount
            // carries, because it is informational and never transferred on
            // its own. It is shown as sent rather than rounded here.
            <span>
              {formatDecimal(quote.feeAmount, { maxFractionDigits: 14 })} {inSymbol}
            </span>
          ),
        },
        {
          label: 'Settles by',
          value: formatDateTime(quote.settlementDeadline),
        },
        {
          label: 'Quote expires',
          value: (
            <span aria-live="polite">
              {formatDateTime(quote.quoteExpiresAt)} ·{' '}
              {expired ? 'Expired' : `in ${formatCountdown(quote.quoteExpiresAt, now)}`}
            </span>
          ),
        },
      ]}
    />
  );
}

/** The token a panel is denominated in, as a pill beside its amount. */
function TokenPillLabel({ symbol }: { symbol: string }) {
  if (!symbol) return null;
  return (
    <span className="dx-swap-token-pill">
      <TokenLogo symbol={symbol} size="sm" />
      {symbol}
    </span>
  );
}
