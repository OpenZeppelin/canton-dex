import { newestRequest } from '../../lib/requestSnapshot';
import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useSignedSubmissions } from '../../app/signedSubmissions';
import { useWalletConnection } from '../../app/walletConnection';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import {
  MAX_SLIPPAGE_BPS,
  venueErrorCode,
  type LpPosition,
  type PoolPause,
  type TokenBalance,
  type WithdrawalQuote,
  type WithdrawalRequest,
} from '../../lib/api/types';
import { formatDateTime } from '../../lib/labels';
import { decimalText, formatExact, parseDecimal } from '../../lib/decimal';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { TextControl } from '../../ui/Field';
import { DEFAULT_SLIPPAGE_BPS, SlippageSettings } from '../../ui/SlippageSettings';
import { RefreshFailure } from '../../ui/States';
import { lacksPoolAccess } from '../onboarding/progress';
import { amountFormatHelp, amountProblem, instrumentLabel, slippageProblem } from '../swap/terms';
import type { WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { hasPendingLiquidityOperation, liquidityFinished, lpBalance, resolved } from './terms';
import { quoteExpiry, refusalTitle, refusedBeforeDispatch, TicketNotices } from './TicketNotices';

/** Quotes, signs, and tracks a withdrawal from one LP position. */
export function WithdrawTicket({
  position,
  accessUnavailable,
  pause,
  balances,
  signer,
  unresolvedRequestId,
  requests,
  onDispatched,
  onSubmitted,
  onSettled,
  onBusyChange,
  onViewActivity,
  onStageChange,
}: {
  position: LpPosition;
  accessUnavailable: boolean;
  /** The position's own pool's pause, where the catalogue lists that pool. */
  pause: PoolPause | undefined;
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  unresolvedRequestId: string | undefined;
  requests?: readonly WithdrawalRequest[];
  onDispatched: (requestId: string | undefined) => void;
  onSubmitted: (request: WithdrawalRequest) => void;
  onSettled?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onViewActivity?: (requestId?: string) => void;
  onStageChange?: (stage: 'amount' | 'review' | 'receipt') => void;
}) {
  const client = useDexClient();
  const { withdrawals: signed } = useSignedSubmissions();
  const { ready: walletReady } = useWalletConnection();
  const live = useLive();
  const accessBlocked = useRef(accessUnavailable);
  accessBlocked.current = accessUnavailable;
  const [lpAmount, setLpAmount] = useState('');
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const [touched, setTouched] = useState(false);
  const [quote, setQuote] = useState<WithdrawalQuote>();
  const [submitted, setSubmitted] = useState<WithdrawalRequest>();
  const [sentRequestId, setSentRequestId] = useState<string | undefined>(() =>
    Object.keys(signed.entries).find((id) => signed.entries[id]?.poolId === position.poolId),
  );
  const [stale, setStale] = useState(false);

  const lp = lpBalance(position);
  const baseSymbol = instrumentLabel(balances, position.baseInstrument);
  const quoteSymbol = instrumentLabel(balances, position.quoteInstrument);

  const requestQuote = useAction(
    () =>
      client.lp.quoteWithdrawal({
        poolId: position.poolId,
        lpAmount: lpAmount.trim(),
        slippageBps: Number(slippageBps.trim()),
      }),
    { observe: false },
  );

  const requestWithdrawal = useAction(async (approved: WithdrawalQuote) => {
    if (accessBlocked.current || !walletReady) return;
    let prepared;
    try {
      prepared = await client.lp.prepareWithdrawal({
        quoteId: approved.quoteId,
        minBaseOut: approved.minBaseOut,
        minQuoteOut: approved.minQuoteOut,
        settlementDeadline: approved.settlementDeadline,
      });
    } catch (cause) {
      if (venueErrorCode(cause) === 'PREPARATION_EXPIRED') {
        setStale(true);
        onDispatched(undefined);
      }
      throw cause;
    }
    if (!live() || accessBlocked.current) return;
    const { terms } = prepared;
    const signature = await signer.sign(prepared, {
      operation: 'Remove liquidity',
      tokenSymbol: lp.symbol,
      amount: `${terms.lpAmount} ${lp.symbol} for at least ${terms.minBaseOut} ${baseSymbol} + ${terms.minQuoteOut} ${quoteSymbol}`,
      recipient: terms.poolName,
      sender: terms.trader,
    });
    if (!live() || accessBlocked.current) return;
    focusNextStage.current = true;
    setSentRequestId(prepared.requestId);
    try {
      return await signed.send(prepared.requestId, position.poolId, {
        preparationId: prepared.preparationId,
        signature,
      });
    } catch (cause) {
      if (refusedBeforeDispatch(cause)) {
        signed.refuse(prepared.requestId, cause);
        focusNextStage.current = true;
        setQuote(undefined);
        setSentRequestId(undefined);
      } else onDispatched(prepared.requestId);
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

  const [submissionRefusal, setSubmissionRefusal] = useState<Error>();
  const restoredRefusal = sentRequestId ? signed.refusals[sentRequestId] : undefined;
  useEffect(() => {
    if (!restoredRefusal) return;
    if (unresolvedRequestId === sentRequestId) onDispatched(undefined);
    setSentRequestId(undefined);
    setQuote(undefined);
    setSubmitted(undefined);
    setSubmissionRefusal(restoredRefusal);
  }, [restoredRefusal, unresolvedRequestId, sentRequestId, onDispatched]);

  function retireQuote() {
    setSubmissionRefusal(undefined);
    setQuote(undefined);
    setSubmitted(undefined);
    setSentRequestId(undefined);
    setStale(false);
    requestQuote.clearError();
    requestWithdrawal.clearError();
  }

  const now = useNow(quote !== undefined);
  const expiry = quote ? quoteExpiry(quote.quoteExpiresAt, now) : undefined;
  const amountError = amountProblem(lpAmount, lp, lp.symbol);
  const slippageError = slippageProblem(slippageBps, MAX_SLIPPAGE_BPS);
  const busy =
    requestQuote.pending ||
    requestWithdrawal.pending ||
    retry.pending ||
    (sentRequestId !== undefined && signed.entries[sentRequestId]?.pending === true);
  const heading = useRef<HTMLHeadingElement>(null);
  const stage = submitted || sentRequestId || unresolvedRequestId ? 'receipt' : quote ? 'review' : 'amount';
  const focusNextStage = useRef(false);
  useEffect(() => {
    if (!focusNextStage.current) return;
    focusNextStage.current = false;
    if (!heading.current?.closest('[hidden]')) heading.current?.focus();
  }, [stage]);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);
  useEffect(() => onStageChange?.(stage), [stage, onStageChange]);
  const visibleRequest = requests?.find((request) => request.requestId === sentRequestId);
  const sentRequest = useAsync(
    (signal) => client.lp.getWithdrawal(sentRequestId!, { signal }),
    [client, sentRequestId],
    {
      enabled: sentRequestId !== undefined && !requestWithdrawal.pending,
      pollWhile: (request) => !liquidityFinished(request),
      intervalMs: (request) =>
        pollingInterval(
          request === undefined || request.status === 'PREPARED' || hasPendingLiquidityOperation(request),
        ),
      retryInitialError: true,
    },
  );
  const receipt = newestRequest(
    submitted,
    sentRequest.data?.requestId === sentRequestId ? sentRequest.data : undefined,
    visibleRequest,
  );
  useEffect(() => {
    if (receipt && receipt.status !== 'PREPARED') signed.forget(receipt.requestId);
  }, [receipt, signed.forget]);
  const confirmed = receipt !== undefined && resolved({ items: [receipt], nextCursor: null }, receipt.requestId);
  const unresolved =
    confirmed && unresolvedRequestId === receipt?.requestId
      ? undefined
      : (unresolvedRequestId ??
        (sentRequestId && signed.entries[sentRequestId] ? sentRequestId : receipt ? undefined : sentRequestId));
  useEffect(() => {
    if (confirmed && unresolvedRequestId === receipt?.requestId) onDispatched(undefined);
  }, [confirmed, unresolvedRequestId, receipt?.requestId, onDispatched]);
  const settledRequest = useRef<string | undefined>(undefined);
  const clearQuoteError = requestQuote.clearError;
  const clearWithdrawalError = requestWithdrawal.clearError;
  useEffect(() => {
    if (
      busy ||
      !sentRequestId ||
      receipt?.requestId !== sentRequestId ||
      receipt.terms.poolId !== position.poolId ||
      receipt.status !== 'SETTLED' ||
      settledRequest.current === sentRequestId
    )
      return;
    settledRequest.current = sentRequestId;
    setLpAmount('');
    setTouched(false);
    setQuote(undefined);
    setStale(false);
    clearQuoteError();
    clearWithdrawalError();
    onSettled?.();
  }, [busy, sentRequestId, receipt, position.poolId, clearQuoteError, clearWithdrawalError, onSettled]);
  const paused = pause?.paused ?? false;

  return (
    <Card className="liquidity-ticket">
      <CardHeader
        title={stage === 'receipt' ? 'Track withdrawal' : stage === 'review' ? 'Review withdrawal' : 'Amounts'}
        titleRef={heading}
        titleTabIndex={-1}
      />
      <CardContent className="p-5 flex flex-col gap-4">
        {submissionRefusal ? (
          <Banner variant="error" title={refusalTitle(submissionRefusal)} size="compact" dismissible={false}>
            {submissionRefusal.message}
          </Banner>
        ) : null}
        {accessUnavailable ? (
          <Banner variant="warning" size="compact" dismissible={false}>
            Pool access is required.
          </Banner>
        ) : null}
        {stage === 'amount' ? (
          <>
            <div className="liquidity-amount-panel">
              <TextControl
                label="LP to remove"
                value={lpAmount}
                inputMode="decimal"
                placeholder="0.00"
                controlClassName="liquidity-amount-input"
                disabled={busy}
                hint={
                  <>
                    <span className="sr-only">{amountFormatHelp(lp.decimals)}</span>
                    {formatExact(lp.available, lp.decimals)} {lp.symbol} available ·{' '}
                    {formatExact(position.allocatedLp, lp.decimals)} LP in withdrawals
                  </>
                }
                error={touched ? amountError : undefined}
                onChange={(event) => {
                  retireQuote();
                  setLpAmount(event.target.value);
                }}
              />
            </div>
            <div className="liquidity-percentage-presets">
              {[25, 50, 75, 100].map((percent) => (
                <Button
                  key={percent}
                  variant="outline"
                  size="sm"
                  disabled={busy || paused || accessUnavailable}
                  onClick={() => {
                    const available = parseDecimal(lp.available);
                    if (!available) return;
                    retireQuote();
                    // Truncate at LP precision so a preset never spends an extra fraction.
                    const units = available.units * BigInt(percent) * 10n ** BigInt(lp.decimals);
                    setLpAmount(
                      decimalText({ units: units / (100n * 10n ** BigInt(available.scale)), scale: lp.decimals }),
                    );
                  }}
                >
                  {percent === 100 ? 'Max' : `${percent}%`}
                </Button>
              ))}
            </div>
            <SlippageSettings
              value={slippageBps}
              disabled={busy}
              error={touched ? slippageError : undefined}
              onChange={(value) => {
                retireQuote();
                setSlippageBps(value);
              }}
            />
            {touched && slippageError ? (
              <p className="text-xs text-destructive" role="status">
                {slippageError}
              </p>
            ) : null}

            {requestQuote.error ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {requestQuote.error.message}
              </Banner>
            ) : null}

            <WalletAction className="w-full" aria-label="Connect wallet to review a withdrawal" disabled={busy}>
              <Button
                className="w-full"
                loading={requestQuote.pending}
                disabled={busy || paused || accessUnavailable}
                onClick={async () => {
                  setTouched(true);
                  if (!walletReady || amountError || slippageError || accessBlocked.current) return;
                  const result = await requestQuote.perform();
                  if (result) {
                    focusNextStage.current = true;
                    requestWithdrawal.clearError();
                    setSubmissionRefusal(undefined);
                    setStale(false);
                    setSubmitted(undefined);
                    setQuote(result);
                  }
                }}
              >
                Review withdrawal
              </Button>
            </WalletAction>
          </>
        ) : null}

        {stage === 'review' && quote && expiry ? (
          <div className="flex flex-col gap-2">
            <div className="bg-surface rounded-md border px-4 py-3.5">
              <DataList
                variant="summary"
                items={[
                  { label: 'LP to remove', value: `${formatExact(quote.lpAmount)} LP` },
                  {
                    label: 'Expected output',
                    value: `${formatExact(quote.expectedBaseOut)} ${baseSymbol} + ${formatExact(quote.expectedQuoteOut)} ${quoteSymbol}`,
                  },
                  {
                    label: 'Minimum output',
                    value: `${formatExact(quote.minBaseOut)} ${baseSymbol} + ${formatExact(quote.minQuoteOut)} ${quoteSymbol} · ${quote.slippageBps / 100}% slippage`,
                  },
                  { label: 'Settles by', value: formatDateTime(quote.settlementDeadline) },
                  expiry.item,
                ]}
              />
            </div>
            <WalletAction
              className="w-full"
              aria-label="Connect wallet to request a withdrawal"
              disabled={requestWithdrawal.pending}
            >
              <Button
                className="w-full"
                loading={requestWithdrawal.pending}
                disabled={
                  accessUnavailable ||
                  expiry.expired ||
                  stale ||
                  unresolvedRequestId !== undefined ||
                  paused ||
                  lacksPoolAccess(requestQuote.error) ||
                  lacksPoolAccess(requestWithdrawal.error)
                }
                onClick={async () => {
                  const request = await requestWithdrawal.perform(quote);
                  if (!request) return;
                  focusNextStage.current = true;
                  setQuote(undefined);
                  setSubmitted(request);
                  onSubmitted(request);
                }}
              >
                Request withdrawal
              </Button>
            </WalletAction>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                focusNextStage.current = true;
                setQuote(undefined);
                requestWithdrawal.clearError();
              }}
            >
              Edit amount
            </Button>
          </div>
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
        <TicketNotices
          error={receipt ? undefined : requestWithdrawal.error}
          stale={stale}
          unresolved={unresolved}
          submitted={receipt}
        />
        {sentRequest.error ? <RefreshFailure error={sentRequest.error} onRetry={sentRequest.reload} /> : null}
        {(receipt || sentRequestId || unresolvedRequestId) && onViewActivity ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => onViewActivity(sentRequestId ?? receipt?.requestId ?? unresolvedRequestId)}
          >
            View activity
          </Button>
        ) : null}
        {submitted || confirmed ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              focusNextStage.current = true;
              retireQuote();
            }}
          >
            New withdrawal
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
