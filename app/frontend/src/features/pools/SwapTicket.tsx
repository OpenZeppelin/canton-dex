import {
  calculateSwapQuote,
  type DexClient,
  type PoolReserves,
  type PoolSummary,
  type SwapDirection,
  type SwapSnapshot,
} from '@canton-dex/client';
import {
  createVenueClock,
  DAML_DECIMAL_PLACES,
  decimalToUnits,
  isPositiveDecimal,
  isQuantized,
  isSameAmount,
  unitsToDecimal,
} from '@canton-dex/shared';
import { Button, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { ArrowUpDown } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { accountActivityHash, parseSnapKeyIndex, toError } from '../../app/helpers';
import { DefinitionList } from './DefinitionList';
import {
  DEFAULT_TOLERANCE_BPS,
  focusShownElement,
  formatFee,
  formatReserve,
  formatShortId,
  formatBasisPoints,
  getBalance,
  getBalanceError,
  type PoolBalances,
  swapReservesConflictMessage,
  swapSnapshotLoadErrorMessage,
  deadlineRangeUnavailableMessage,
} from './helpers';
import { LocalTime } from '../../app/LocalTime';
import { SnapKeyIndexField } from '../../app/SnapKeyIndexField';
import { TolerancePicker } from './TolerancePicker';
import { useSwapRequest } from './useSwapRequest';
import { useTimeReached } from './useTimeReached';

const DEFAULT_DEADLINE_MS = 600_000;
const MIN_REVIEW_MARGIN_MS = 10_000;
const DEADLINE_SECOND_DECIMALS = 3;
// Canton timestamps end in year 9999.
const MAX_LEDGER_TIME_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

type SwapQuoteInput = Parameters<typeof calculateSwapQuote>[0];
type SwapQuote = ReturnType<typeof calculateSwapQuote>;
type SwapAmounts = Extract<SwapQuote, { outcome: 'quoted' }>['amounts'];

interface ReportedSnapshot {
  snapshot: SwapSnapshot;
  getVenueTimeMs: () => number;
}

type SnapshotRead = { outcome: 'loaded'; data: ReportedSnapshot } | { outcome: 'obsolete' | 'failed' };

interface SwapReview extends ReportedSnapshot {
  input: SwapQuoteInput;
  amounts: SwapAmounts;
  /** Epoch milliseconds on the venue's clock. */
  settlementDeadlineMs: number;
  authorizeByMs: number;
  /** A changed review keeps its terms on screen, but a refresh showed another pool state or fee. */
  status: 'current' | 'changed';
  notice: string | undefined;
}

interface DeadlineRange {
  minMs: number;
  maxMs: number;
}

function getSwapTokens(pool: PoolSummary, direction: SwapDirection) {
  const base = { symbol: pool.baseSymbol, decimals: pool.baseDecimals, admin: pool.baseAdmin };
  const quote = { symbol: pool.quoteSymbol, decimals: pool.quoteDecimals, admin: pool.quoteAdmin };
  return direction === 'BaseToQuote' ? { tokenIn: base, tokenOut: quote } : { tokenIn: quote, tokenOut: base };
}

function findDeadlineRange({ snapshot }: ReportedSnapshot): DeadlineRange | undefined {
  const maxMs = Math.min(snapshot.maxDeadlineMs, MAX_LEDGER_TIME_MS - snapshot.reportedAtMs);
  // The venue needs its full signing window when it receives the request, after the trader reviews it.
  const minMs = snapshot.minDeadlineMs + MIN_REVIEW_MARGIN_MS;
  return minMs <= maxMs ? { minMs, maxMs } : undefined;
}

const toSeconds = (ms: number) => unitsToDecimal(BigInt(ms), DEADLINE_SECOND_DECIMALS);

/** The field takes seconds. Deadline checks use whole milliseconds. */
function parseDeadlineMs(text: string) {
  if (!isPositiveDecimal(text) || !isQuantized(text, DEADLINE_SECOND_DECIMALS)) return undefined;
  return decimalToUnits(text) / 10n ** BigInt(DAML_DECIMAL_PLACES - DEADLINE_SECOND_DECIMALS);
}

function isInDeadlineRange(deadlineMs: bigint | undefined, range: DeadlineRange | undefined) {
  return (
    deadlineMs !== undefined &&
    range !== undefined &&
    deadlineMs >= BigInt(range.minMs) &&
    deadlineMs <= BigInt(range.maxMs)
  );
}

function getDeadlineHint(range: DeadlineRange | undefined) {
  return range
    ? `From ${toSeconds(range.minMs)} to ${toSeconds(range.maxMs)} seconds after the review.`
    : 'No settlement deadline is available for this swap.';
}

/** Reserves belong to the pool state. The fee can change while the state ID stays the same. */
type SwapReserves = Pick<PoolReserves, 'baseReserve' | 'quoteReserve'>;

function hasConflictingReserves(earlier: SwapReserves, later: SwapReserves) {
  return (
    !isSameAmount(later.baseReserve, earlier.baseReserve) || !isSameAmount(later.quoteReserve, earlier.quoteReserve)
  );
}

/** Says what changed the price since the earlier snapshot, or undefined when neither the state nor the fee did. */
function getChangeNotice(estimated: SwapSnapshot, reviewed: SwapSnapshot) {
  const stateChanged = reviewed.stateCid !== estimated.stateCid;
  const feeChanged = reviewed.feeBps !== estimated.feeBps;
  if (stateChanged && feeChanged) return 'The pool state and the fee changed since your estimate.';
  if (stateChanged) return 'The pool state changed since your estimate.';
  return feeChanged ? 'The fee changed since your estimate.' : undefined;
}

function quoteSwap(pool: PoolSummary, snapshot: SwapSnapshot, input: SwapQuoteInput): SwapQuote {
  if (snapshot.baseDecimals !== pool.baseDecimals || snapshot.quoteDecimals !== pool.quoteDecimals)
    return { outcome: 'invalid-pool' };
  return calculateSwapQuote(input, snapshot);
}

function getReviewAlert(status: 'signing-closed' | 'changed') {
  return status === 'signing-closed'
    ? 'The signing window closed. Edit the swap to review new terms.'
    : 'The pool state or the fee changed after your review. Edit the swap to review new terms.';
}

function getSwapQuoteError(outcome: Exclude<SwapQuote['outcome'], 'quoted'>, outputSymbol: string) {
  if (outcome === 'invalid-pool') return 'Cannot calculate a quote from the pool data the venue supplied.';
  if (outcome === 'invalid-tolerance') return 'Choose a tolerance from the list.';
  return `Try a different amount. The payout in ${outputSymbol} rounds to zero or the input is too large.`;
}

const activityLink = (
  <Button asChild variant="link" className="justify-self-start px-0">
    <a href={accountActivityHash}>View swap activity</a>
  </Button>
);

/** For a quote, the browser sends only the pool ID to the venue and prices the swap locally from the response. */
export function SwapTicket({
  client,
  balances,
  onFinished,
  pool,
  canSwap,
  statusId,
}: {
  client: DexClient;
  balances: PoolBalances;
  onFinished: () => void;
  pool: PoolSummary;
  canSwap: boolean;
  statusId: string;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const amountId = `${headingId}-amount`;
  const outputId = `${headingId}-output`;
  const deadlineId = `${headingId}-deadline`;
  const { poolId } = pool;
  const [direction, setDirection] = useState<SwapDirection>('BaseToQuote');
  const [amountIn, setAmountIn] = useState('');
  const [toleranceBps, setToleranceBps] = useState<number>(DEFAULT_TOLERANCE_BPS);
  const [deadlineSeconds, setDeadlineSeconds] = useState<string>();
  const [review, setReview] = useState<SwapReview>();
  const [snapshotRead, setSnapshotRead] = useState<{ data?: ReportedSnapshot; error?: Error }>({});
  const readGeneration = useRef(0);
  const reviewRequest = useRef<AbortController>(undefined);
  const reservesByState = useRef(new Map<string, SwapReserves>());
  const editRequested = useRef(false);
  const reviewRef = useRef<SwapReview>(undefined);
  const swapRequest = useSwapRequest(client, poolId);
  const request = swapRequest.status;
  useEffect(() => {
    if (request?.outcome === 'confirmed') onFinished();
  }, [request?.outcome, onFinished]);
  const [keyIndexText, setKeyIndexText] = useState('0');
  const keyIndex = parseSnapKeyIndex(keyIndexText);

  /** Invalidate in-flight authorization as soon as the review changes. */
  function showReview(next: SwapReview | undefined) {
    reviewRef.current = next;
    setReview(next);
  }

  // Fence pending reads as soon as `canSwap` turns false.
  useLayoutEffect(() => {
    if (!canSwap) {
      setSnapshotRead({});
      showReview(undefined);
      reviewAction.clearError();
    }
    return () => {
      readGeneration.current++;
      reviewRequest.current?.abort();
      reviewRef.current = undefined;
    };
  }, [canSwap]);

  async function loadSnapshot(signal: AbortSignal): Promise<SnapshotRead> {
    const generation = readGeneration.current;
    const isObsolete = () => signal.aborted || generation !== readGeneration.current;
    try {
      const snapshot = await client.swaps.loadSwapSnapshot(poolId, { signal });
      if (isObsolete()) return { outcome: 'obsolete' };
      const { stateCid, baseReserve, quoteReserve } = snapshot;
      const previous = reservesByState.current.get(stateCid);
      if (previous && hasConflictingReserves(previous, snapshot)) throw new Error(swapReservesConflictMessage);
      if (!previous) reservesByState.current.set(stateCid, { baseReserve, quoteReserve });
      const data = { snapshot, getVenueTimeMs: createVenueClock(snapshot.reportedAtMs) };
      setSnapshotRead({ data });
      // A refresh that prices the swap differently leaves the open review's terms on screen but stops them counting.
      const current = reviewRef.current;
      if (
        current?.status === 'current' &&
        current.getVenueTimeMs() < current.settlementDeadlineMs &&
        getChangeNotice(current.snapshot, snapshot) !== undefined
      )
        showReview({ ...current, status: 'changed' });
      reviewAction.clearError();
      return { outcome: 'loaded', data };
    } catch (cause) {
      if (isObsolete()) return { outcome: 'obsolete' };
      readGeneration.current++;
      reviewRequest.current?.abort();
      setSnapshotRead({ error: toError(cause) });
      showReview(undefined);
      return { outcome: 'failed' };
    }
  }

  const { reload } = useAsync(
    async (signal) => {
      await loadSnapshot(signal);
      return true;
    },
    { enabled: canSwap, pollWhile: () => true },
  );
  const live = canSwap ? snapshotRead.data : undefined;
  const readError = canSwap ? snapshotRead.error : undefined;

  const { tokenIn, tokenOut } = getSwapTokens(pool, direction);
  const amount = amountIn.trim();
  const isWellFormed = isPositiveDecimal(amount) && isQuantized(amount, tokenIn.decimals);
  const amountInvalid = amount !== '' && !isWellFormed;
  const input: SwapQuoteInput = { direction, amountIn: amount, toleranceBps };
  const estimate = live && isWellFormed ? quoteSwap(pool, live.snapshot, input) : undefined;
  const range = live ? findDeadlineRange(live) : undefined;
  const defaultDeadlineMs = range ? Math.min(Math.max(DEFAULT_DEADLINE_MS, range.minMs), range.maxMs) : undefined;
  const deadlineText = deadlineSeconds ?? toSeconds(defaultDeadlineMs ?? DEFAULT_DEADLINE_MS);
  const deadlineMs = parseDeadlineMs(deadlineText.trim());
  const deadlineValid = isInDeadlineRange(deadlineMs, range);
  const deadlineInvalid = live !== undefined && !deadlineValid;
  const balanceError =
    isWellFormed && getBalanceError(getBalance(balances, tokenIn.admin, tokenIn.symbol), amount, tokenIn.symbol);
  const covered = balances !== 'unavailable' && !balanceError;
  const canReview = covered && canSwap && estimate?.outcome === 'quoted' && deadlineValid;
  const amountError = amountInvalid
    ? `Enter a positive amount with at most ${String(tokenIn.decimals)} decimal places.`
    : estimate?.outcome === 'invalid-amount'
      ? getSwapQuoteError(estimate.outcome, tokenOut.symbol)
      : balanceError || undefined;

  const reviewAction = useAction(
    async (terms: SwapQuoteInput, termsDeadlineMs: bigint, estimated: ReportedSnapshot) => {
      const controller = new AbortController();
      reviewRequest.current = controller;
      const read = await loadSnapshot(controller.signal);
      reviewRequest.current = undefined;
      if (read.outcome !== 'loaded' || controller.signal.aborted) return;
      const fresh = read.data;
      const quote = quoteSwap(pool, fresh.snapshot, terms);
      if (quote.outcome !== 'quoted')
        throw new Error(getSwapQuoteError(quote.outcome, getSwapTokens(pool, terms.direction).tokenOut.symbol));
      const freshRange = findDeadlineRange(fresh);
      if (!isInDeadlineRange(termsDeadlineMs, freshRange)) throw new Error(getDeadlineHint(freshRange));
      const settlementDeadlineMs = fresh.snapshot.reportedAtMs + Number(termsDeadlineMs);
      showReview({
        ...fresh,
        input: terms,
        amounts: quote.amounts,
        settlementDeadlineMs,
        authorizeByMs: settlementDeadlineMs - fresh.snapshot.minDeadlineMs,
        status: 'current',
        notice: getChangeNotice(estimated.snapshot, fresh.snapshot),
      });
    },
  );

  const signingClosed = useTimeReached(
    review?.status === 'current' ? review.authorizeByMs : undefined,
    review?.getVenueTimeMs,
  );

  const mode = request ? 'request' : review ? 'review' : 'edit';
  const shownMode = useRef(mode);
  useEffect(() => {
    if (shownMode.current === mode) return;
    shownMode.current = mode;
    // If a refresh closes the review, leave focus on any control the trader is still using.
    const focusLeft = !document.activeElement || document.activeElement === document.body;
    if (mode !== 'edit' || editRequested.current || focusLeft) focusShownElement(heading.current);
    editRequested.current = false;
  }, [mode]);

  function getDeadlineStatus() {
    if (!canSwap) return deadlineRangeUnavailableMessage;
    return live ? getDeadlineHint(range) : 'The deadline range will appear when the pool data loads.';
  }

  function editSwap(change: () => void) {
    change();
    showReview(undefined);
    reviewAction.clearError();
    swapRequest.reset();
  }

  function onNewSwap() {
    editRequested.current = true;
    editSwap(() => {
      setAmountIn('');
    });
  }

  let title = 'Swap';
  let panel;
  if (request) {
    title = 'Swap request';
    panel =
      request.outcome === 'pending' ? (
        <div className="grid gap-3">
          <p role="status">Waiting for Canton to record your swap.</p>
          <p className="pool-caption">
            Check status asks Canton about this swap. When Canton confirms that the request expired without a swap, you
            can review a new one.
          </p>
          <LoadingButton loading={swapRequest.pending} onClick={() => void swapRequest.checkStatus()}>
            Check status
          </LoadingButton>
          {activityLink}
        </div>
      ) : (
        <div className="grid gap-3">
          <div role="status" className="grid gap-3 text-sm">
            <p>
              {request.outcome === 'confirmed'
                ? 'Canton recorded your swap. View swap activity for its settlement and the amount you receive.'
                : 'Canton recorded no swap for this request before its deadline. You can review a new swap.'}
            </p>
            <details>
              <summary className="cursor-pointer">Request reference</summary>
              <code className="break-all text-xs">{request.reference.requestId}</code>
            </details>
          </div>
          {activityLink}
          <Button variant="outline" onClick={onNewSwap}>
            New swap
          </Button>
        </div>
      );
  } else if (review) {
    const { input: reviewed, amounts, snapshot, settlementDeadlineMs, authorizeByMs, getVenueTimeMs } = review;
    const status = signingClosed ? 'signing-closed' : review.status;
    const tokens = getSwapTokens(pool, reviewed.direction);
    title = 'Review swap';
    panel = (
      <div role="group" aria-labelledby={headingId} className="grid gap-4">
        {review.notice && <p className="text-sm">{review.notice}</p>}
        <DefinitionList
          valueClassName="tabular-nums"
          rows={[
            ['You pay', `${reviewed.amountIn} ${tokens.tokenIn.symbol}`],
            ['You receive about', `${amounts.amountOut} ${tokens.tokenOut.symbol}`],
            ['At least', `${amounts.minOut} ${tokens.tokenOut.symbol}`],
            ['Fee', formatFee(amounts.feeAmount, tokens.tokenIn.symbol, snapshot.feeBps)],
            ['Slippage tolerance', formatBasisPoints(reviewed.toleranceBps)],
            ['Authorize by', <LocalTime key="authorize-by" time={authorizeByMs} />],
            ['Settlement deadline', <LocalTime key="deadline" time={settlementDeadlineMs} />],
            [
              'Venue-reported reserves',
              `${formatReserve(snapshot.baseReserve)} ${pool.baseSymbol} + ${formatReserve(snapshot.quoteReserve)} ${pool.quoteSymbol}`,
            ],
            [
              'Venue-reported state',
              <code key="state" title={snapshot.stateCid} className="text-xs">
                {formatShortId(snapshot.stateCid)}
              </code>,
            ],
            ['Reported at', <LocalTime key="reported" time={snapshot.reportedAtMs} />],
          ]}
        />
        {status !== 'current' ? (
          <p role="alert" className="text-sm text-destructive">
            {getReviewAlert(status)}
          </p>
        ) : (
          <>
            <p className="pool-caption">
              Authorizing locks {reviewed.amountIn} {tokens.tokenIn.symbol} until the venue settles the swap or returns
              the funds. After the settlement deadline, you can also withdraw them in Swap activity.
            </p>
            {swapRequest.wallet === 'cip103' && (
              <p className="pool-caption">
                When you authorize, your wallet’s participant receives these swap terms to prepare the transaction.
              </p>
            )}
            {swapRequest.wallet === 'snap' && (
              <>
                <p className="pool-caption">
                  When you authorize, the venue receives these swap terms to prepare the transaction for your Snap.
                </p>
                <SnapKeyIndexField value={keyIndexText} disabled={swapRequest.pending} onChange={setKeyIndexText} />
              </>
            )}
            {!swapRequest.wallet && (
              <ActionNotice>Connect the wallet for your verified party to authorize.</ActionNotice>
            )}
          </>
        )}
        <LoadingButton
          type="button"
          loading={swapRequest.pending}
          disabled={
            !covered ||
            status !== 'current' ||
            !swapRequest.canAuthorize ||
            (swapRequest.wallet === 'snap' && keyIndex === undefined)
          }
          onClick={() => {
            if (getVenueTimeMs() >= authorizeByMs) return;
            void swapRequest.authorize(
              {
                direction: reviewed.direction,
                amountIn: reviewed.amountIn,
                minOut: amounts.minOut,
                settlementDeadline: new Date(settlementDeadlineMs).toISOString(),
              },
              () =>
                reviewRef.current === review && review.status === 'current' && getVenueTimeMs() < settlementDeadlineMs,
              keyIndex,
              getVenueTimeMs,
            );
          }}
        >
          Authorize swap
        </LoadingButton>
        <Button
          type="button"
          variant="outline"
          disabled={swapRequest.pending}
          onClick={() => {
            editRequested.current = true;
            editSwap(() => undefined);
          }}
        >
          Edit swap
        </Button>
      </div>
    );
  } else {
    const quoted = estimate?.outcome === 'quoted' ? estimate.amounts : undefined;
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (canReview && deadlineMs !== undefined && live) void reviewAction.perform(input, deadlineMs, live);
        }}
      >
        <div className="swap-amount-fields">
          <div className="liquidity-amount-panel swap-amount-panel">
            <Label id={`${amountId}-label`} htmlFor={amountId}>
              You pay
            </Label>
            <div className="swap-amount-row">
              <Input
                id={amountId}
                value={amountIn}
                inputMode="decimal"
                placeholder="0.00"
                className="liquidity-amount-input"
                disabled={reviewAction.pending}
                aria-labelledby={`${amountId}-label ${amountId}-symbol`}
                aria-invalid={amountError !== undefined}
                aria-describedby={amountError === undefined ? undefined : `${amountId}-error`}
                onChange={(event) => {
                  editSwap(() => {
                    setAmountIn(event.target.value);
                  });
                }}
              />
              <span id={`${amountId}-symbol`} className="swap-amount-symbol">
                {tokenIn.symbol}
              </span>
            </div>
            {amountError && (
              <p className="text-xs text-destructive" id={`${amountId}-error`}>
                {amountError}
              </p>
            )}
          </div>
          <div className="swap-direction">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="swap-direction-button"
              aria-label="Switch direction"
              title="Switch direction"
              disabled={reviewAction.pending}
              onClick={() => {
                editSwap(() => {
                  setDirection(direction === 'BaseToQuote' ? 'QuoteToBase' : 'BaseToQuote');
                });
              }}
            >
              <ArrowUpDown aria-hidden="true" />
            </Button>
          </div>
          <div className="liquidity-amount-panel swap-amount-panel">
            <Label id={`${outputId}-label`} htmlFor={outputId}>
              You receive
            </Label>
            <div className="swap-amount-row">
              <Input
                id={outputId}
                value={quoted?.amountOut ?? ''}
                placeholder="0.00"
                className="liquidity-amount-input"
                readOnly
                aria-labelledby={`${outputId}-label ${outputId}-symbol`}
                aria-describedby={quoted && live ? `${outputId}-note` : undefined}
              />
              <span id={`${outputId}-symbol`} className="swap-amount-symbol">
                {tokenOut.symbol}
              </span>
            </div>
          </div>
        </div>
        {canSwap && !live && !readError && (
          <p role="status" className="pool-caption">
            Loading pool data from the venue…
          </p>
        )}
        {estimate && estimate.outcome !== 'quoted' && estimate.outcome !== 'invalid-amount' && (
          <p className="text-xs text-destructive">{getSwapQuoteError(estimate.outcome, tokenOut.symbol)}</p>
        )}
        <div className="swap-options">
          <TolerancePicker
            className="swap-option-row"
            toleranceBps={toleranceBps}
            disabled={reviewAction.pending}
            onChange={(preset) => {
              editSwap(() => {
                setToleranceBps(preset);
              });
            }}
          />
          <div className="swap-deadline">
            <div className="swap-option-row">
              <Label htmlFor={deadlineId}>
                Settlement deadline <span className="sr-only">(seconds)</span>
              </Label>
              <div className="swap-deadline-field">
                <Input
                  id={deadlineId}
                  value={deadlineText}
                  inputMode="decimal"
                  className="swap-deadline-input"
                  disabled={reviewAction.pending}
                  aria-invalid={deadlineInvalid}
                  aria-describedby={`${deadlineId}-hint`}
                  onChange={(event) => {
                    editSwap(() => {
                      setDeadlineSeconds(event.target.value);
                    });
                  }}
                />
                <span aria-hidden="true" className="swap-deadline-unit">
                  s
                </span>
              </div>
            </div>
            <p id={`${deadlineId}-hint`} className={deadlineInvalid ? 'text-xs text-destructive' : 'pool-caption'}>
              {getDeadlineStatus()}
            </p>
          </div>
          {live && (
            <dl className="swap-option-row">
              <dt>Swap fee</dt>
              <dd>{formatBasisPoints(live.snapshot.feeBps, { padFraction: true })}</dd>
            </dl>
          )}
        </div>
        {quoted && live && (
          <div className="grid gap-3">
            <p id={`${outputId}-note`} className="pool-caption">
              This amount is an estimate. If the swap settles, you receive at least the minimum shown below.
            </p>
            <DefinitionList
              label="Estimate"
              valueClassName="tabular-nums"
              rows={[
                ['At least', `${quoted.minOut} ${tokenOut.symbol}`],
                ['Fee', formatFee(quoted.feeAmount, tokenIn.symbol, live.snapshot.feeBps)],
              ]}
            />
            <p className="pool-caption">
              Your browser calculated this estimate from the venue’s pool data, reported at{' '}
              <LocalTime time={live.snapshot.reportedAtMs} />.
            </p>
          </div>
        )}
        <LoadingButton
          type="submit"
          className="swap-review-button"
          loading={reviewAction.pending}
          disabled={!canReview}
          aria-describedby={canSwap ? undefined : statusId}
        >
          Review swap
        </LoadingButton>
      </form>
    );
  }
  return (
    <>
      <h2 id={headingId} ref={heading} tabIndex={-1} className={mode === 'edit' ? 'sr-only' : undefined}>
        {title}
      </h2>
      {panel}
      {review && !request && balanceError && (
        <p role="alert" className="text-xs text-destructive">
          {balanceError}
        </p>
      )}
      <ErrorBanner error={readError} title={swapSnapshotLoadErrorMessage} size="compact" onRetry={reload} />
      <ErrorBanner error={reviewAction.error} title="Could not review the swap" size="compact" />
      <ErrorBanner error={swapRequest.error} title="Swap request failed" size="compact" />
    </>
  );
}
