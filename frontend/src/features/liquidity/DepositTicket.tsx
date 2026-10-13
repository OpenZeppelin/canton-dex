import { newestRequest } from '../../lib/requestSnapshot';
import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useSignedSubmissions } from '../../app/signedSubmissions';
import { useWalletConnection } from '../../app/walletConnection';
import { useAction, useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import {
  MAX_SLIPPAGE_BPS,
  venueErrorCode,
  type DepositQuote,
  type DepositRequest,
  type PoolDetail,
  type PoolPause,
  type PoolSummary,
  type TokenBalance,
  type TokenBalances,
} from '../../lib/api/types';
import { formatDecimal, formatExact, isZeroAmount } from '../../lib/decimal';
import { formatDateTime, formatFeeBps } from '../../lib/labels';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { SelectControl, TextControl } from '../../ui/Field';
import { DEFAULT_SLIPPAGE_BPS, SlippageSettings } from '../../ui/SlippageSettings';
import { ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { lacksPoolAccess } from '../onboarding/progress';
import { amountFormatHelp, amountProblem, balanceOf, instrumentLabel, slippageProblem } from '../swap/terms';
import type { WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import {
  depositRatio,
  maximumDepositAmounts,
  pairedDepositAmounts,
  type DepositPair,
  type DepositSide,
} from './depositAmounts';
import { hasPendingLiquidityOperation, liquidityFinished, resolved } from './terms';
import { quoteExpiry, refusalTitle, refusedBeforeDispatch, TicketNotices } from './TicketNotices';

function formatEstimate(value: string): string {
  const leadingZeros = /^0\.(0*)/.exec(value)?.[1]?.length ?? 0;
  return formatDecimal(value, { maxFractionDigits: Math.max(6, leadingZeros + 2) });
}

/** Matches the pair to the pool, then reviews and signs the venue's quote. */
export function DepositTicket({
  pools,
  accessUnavailable,
  pool,
  pause,
  poolId,
  onPoolId,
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
  showPoolSelector = true,
  showPoolDetails = true,
}: {
  /** Only the pools the trader's current access opens. */
  pools: readonly PoolSummary[];
  accessUnavailable: boolean;
  pool: AsyncResult<PoolDetail>;
  /** The selected pool's pause, from the catalogue the desk keeps reading. */
  pause: PoolPause;
  poolId: string;
  onPoolId: (poolId: string) => void;
  balances: AsyncResult<TokenBalances>;
  signer: WalletSigner;
  unresolvedRequestId: string | undefined;
  requests?: readonly DepositRequest[];
  onDispatched: (requestId: string | undefined) => void;
  onSubmitted: (request: DepositRequest) => void;
  onSettled: () => void;
  onBusyChange?: (busy: boolean) => void;
  onViewActivity?: (requestId?: string) => void;
  onStageChange?: (stage: 'amount' | 'review' | 'receipt') => void;
  showPoolSelector?: boolean;
  showPoolDetails?: boolean;
}) {
  const client = useDexClient();
  const { deposits: signed } = useSignedSubmissions();
  const { ready: walletReady } = useWalletConnection();
  const live = useLive();
  const accessBlocked = useRef(accessUnavailable);
  accessBlocked.current = accessUnavailable;
  const [input, setInput] = useState<{ side: DepositSide; amount: string }>({ side: 'base', amount: '' });
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const [touched, setTouched] = useState(false);
  const [quote, setQuote] = useState<DepositQuote>();
  const [submitted, setSubmitted] = useState<DepositRequest>();
  const [sentRequestId, setSentRequestId] = useState<string | undefined>(() =>
    Object.keys(signed.entries).find((id) => signed.entries[id]?.poolId === poolId),
  );
  const retiredRequest = useRef<string | undefined>(undefined);
  const [stale, setStale] = useState(false);

  const held = balances.data?.balances ?? [];
  const settings = pool.data?.settings;
  const baseSymbol = settings ? instrumentLabel(held, settings.baseInstrumentId) : '';
  const quoteSymbol = settings ? instrumentLabel(held, settings.quoteInstrumentId) : '';
  const baseBalance = settings ? balanceOf(held, settings.baseInstrumentId) : undefined;
  const quoteBalance = settings ? balanceOf(held, settings.quoteInstrumentId) : undefined;
  const pair = settings
    ? pairedDepositAmounts(settings, input.side, input.amount, baseBalance?.decimals, quoteBalance?.decimals)
    : undefined;
  const maxBase = input.side === 'base' ? input.amount : (pair?.base ?? '');
  const maxQuote = input.side === 'quote' ? input.amount : (pair?.quote ?? '');
  const maximum = settings
    ? {
        base: maximumDepositAmounts(settings, 'base', baseBalance, quoteBalance),
        quote: maximumDepositAmounts(settings, 'quote', baseBalance, quoteBalance),
      }
    : undefined;
  const ratio = settings ? depositRatio(settings) : undefined;

  const requestQuote = useAction(
    (amounts: DepositPair) =>
      client.lp.quoteDeposit({
        poolId,
        maxBaseAmount: amounts.base,
        maxQuoteAmount: amounts.quote,
        slippageBps: Number(slippageBps.trim()),
      }),
    { observe: false },
  );

  // Once the signature has left, an ambiguous failure is handed up for recovery
  // rather than offered for signing again.
  const requestDeposit = useAction(async (approved: DepositQuote) => {
    if (accessBlocked.current || !walletReady) return;
    let prepared;
    try {
      prepared = await client.lp.prepareDeposit({
        quoteId: approved.quoteId,
        minLpOut: approved.minLpOut,
        minRatio: approved.minRatio,
        maxRatio: approved.maxRatio,
        settlementDeadline: approved.settlementDeadline,
      });
    } catch (cause) {
      // The quote's earlier request may already be on the ledger; read it back.
      if (venueErrorCode(cause) === 'PREPARATION_EXPIRED') {
        setStale(true);
        onDispatched(undefined);
      }
      throw cause;
    }
    if (!live() || accessBlocked.current) return;
    const { terms } = prepared;
    const signature = await signer.sign(prepared, {
      operation: 'Add liquidity',
      tokenSymbol: `${baseSymbol} + ${quoteSymbol}`,
      amount: `Up to ${terms.maxBaseAmount} ${baseSymbol} + ${terms.maxQuoteAmount} ${quoteSymbol} for at least ${terms.minLpOut} LP`,
      recipient: terms.poolName,
      sender: terms.trader,
    });
    if (!live() || accessBlocked.current) return;
    focusNextStage.current = true;
    setSentRequestId(prepared.requestId);
    try {
      return await signed.send(prepared.requestId, poolId, {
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
    requestDeposit.clearError();
  }

  const now = useNow(quote !== undefined);
  const expiry = quote ? quoteExpiry(quote.quoteExpiresAt, now) : undefined;

  const inputError = amountProblem(
    input.amount,
    input.side === 'base' ? baseBalance : quoteBalance,
    (input.side === 'base' ? baseSymbol : quoteSymbol) || 'this token',
  );
  const matchError =
    input.amount.trim() && !inputError && !pair
      ? ratio
        ? "This amount cannot be matched at the pool's precision."
        : 'Pool price is unavailable.'
      : undefined;
  const baseError =
    input.side === 'base'
      ? (inputError ?? matchError)
      : pair
        ? amountProblem(pair.base, baseBalance, baseSymbol)
        : undefined;
  const quoteError =
    input.side === 'quote'
      ? (inputError ?? matchError)
      : pair
        ? amountProblem(pair.quote, quoteBalance, quoteSymbol)
        : undefined;
  const slippageError = slippageProblem(slippageBps, MAX_SLIPPAGE_BPS);
  const busy =
    requestQuote.pending ||
    requestDeposit.pending ||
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
  const sentRequest = useAsync((signal) => client.lp.getDeposit(sentRequestId!, { signal }), [client, sentRequestId], {
    enabled: sentRequestId !== undefined && !requestDeposit.pending,
    pollWhile: (request) => !liquidityFinished(request),
    intervalMs: (request) =>
      pollingInterval(request === undefined || request.status === 'PREPARED' || hasPendingLiquidityOperation(request)),
    retryInitialError: true,
  });
  const tracked = newestRequest(
    submitted,
    sentRequest.data?.requestId === sentRequestId ? sentRequest.data : undefined,
    visibleRequest,
  );
  useEffect(() => {
    if (tracked && tracked.status !== 'PREPARED') signed.forget(tracked.requestId);
  }, [tracked, signed.forget]);
  const confirmed = tracked !== undefined && resolved({ items: [tracked], nextCursor: null }, tracked.requestId);
  const unconfirmed =
    confirmed && unresolvedRequestId === tracked?.requestId
      ? undefined
      : (unresolvedRequestId ??
        (sentRequestId && signed.entries[sentRequestId] ? sentRequestId : tracked ? undefined : sentRequestId));
  const settled =
    sentRequestId !== undefined &&
    tracked?.requestId === sentRequestId &&
    tracked.terms.poolId === poolId &&
    tracked.status === 'SETTLED';
  const clearQuoteError = requestQuote.clearError;
  const clearDepositError = requestDeposit.clearError;

  useEffect(() => {
    // Let in-flight quote and submit responses finish before retiring this draft.
    if (!settled || busy || retiredRequest.current === sentRequestId) return;
    retiredRequest.current = sentRequestId;
    setInput({ side: 'base', amount: '' });
    setTouched(false);
    setQuote(undefined);
    setStale(false);
    clearQuoteError();
    clearDepositError();
    onSettled();
  }, [settled, busy, sentRequestId, clearQuoteError, clearDepositError, onSettled]);

  useEffect(() => {
    if (confirmed && unresolvedRequestId === tracked?.requestId) {
      onDispatched(undefined);
    }
  }, [confirmed, unresolvedRequestId, tracked?.requestId, onDispatched]);

  if (pool.loading && !pool.data) return <Loading label="Loading the pool" />;

  return (
    <Card className="liquidity-ticket">
      <CardHeader
        title={stage === 'receipt' ? 'Track deposit' : quote ? 'Review deposit' : 'Amounts'}
        titleRef={heading}
        titleTabIndex={-1}
        description={
          showPoolDetails && pool.data
            ? isZeroAmount(pool.data.settings.lpTokenSupply)
              ? `Empty pool · initial ratio ${formatExact(pool.data.settings.initialRatio)} ${quoteSymbol} per ${baseSymbol}`
              : `Fee ${formatFeeBps(pool.data.settings.feeBps)}`
            : undefined
        }
        actions={
          showPoolSelector ? (
            <SelectControl
              label="Pool"
              hideLabel
              controlClassName="h-8 text-xs"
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
          ) : undefined
        }
      />
      <CardContent className="p-5 flex flex-col gap-4">
        {submissionRefusal ? (
          <Banner variant="error" title={refusalTitle(submissionRefusal)} size="compact" dismissible={false}>
            {submissionRefusal.message}
          </Banner>
        ) : null}
        {pool.error && !pool.data ? <ErrorState error={pool.error} onRetry={pool.reload} /> : null}
        {pool.error && pool.data ? <RefreshFailure error={pool.error} onRetry={pool.reload} /> : null}
        {balances.error ? <RefreshFailure error={balances.error} onRetry={balances.reload} /> : null}

        {stage === 'amount' ? (
          <>
            <div className="liquidity-amounts">
              <DepositAmount
                symbol={baseSymbol || 'base'}
                value={maxBase}
                balance={baseBalance}
                disabled={busy}
                error={touched ? baseError : undefined}
                onChange={(value) => {
                  retireQuote();
                  setInput({ side: 'base', amount: value });
                }}
                onMax={
                  maximum?.base
                    ? () => {
                        retireQuote();
                        const matched = maximum.base!;
                        setInput({ side: matched.side, amount: matched[matched.side] });
                      }
                    : undefined
                }
              />
              <DepositAmount
                symbol={quoteSymbol || 'quote'}
                value={maxQuote}
                balance={quoteBalance}
                disabled={busy}
                error={touched ? quoteError : undefined}
                onChange={(value) => {
                  retireQuote();
                  setInput({ side: 'quote', amount: value });
                }}
                onMax={
                  maximum?.quote
                    ? () => {
                        retireQuote();
                        const matched = maximum.quote!;
                        setInput({ side: matched.side, amount: matched[matched.side] });
                      }
                    : undefined
                }
              />
            </div>
            {ratio ? (
              <p className="liquidity-deposit-ratio">
                {settings && isZeroAmount(settings.lpTokenSupply) ? 'Initial price · ' : ''}1 {baseSymbol} ={' '}
                {formatEstimate(ratio)} {quoteSymbol}
              </p>
            ) : null}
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

            <WalletAction className="w-full" aria-label="Connect wallet to review a deposit" disabled={busy}>
              <Button
                className="w-full"
                loading={requestQuote.pending}
                disabled={
                  busy ||
                  pools.length === 0 ||
                  pause.paused ||
                  accessUnavailable ||
                  balances.error !== undefined ||
                  pool.error !== undefined
                }
                onClick={async () => {
                  setTouched(true);
                  if (!walletReady || baseError || quoteError || slippageError || accessBlocked.current || !pair)
                    return;
                  setInput({ side: input.side, amount: pair[input.side] });
                  const result = await requestQuote.perform(pair);
                  if (result) {
                    focusNextStage.current = true;
                    requestDeposit.clearError();
                    setSubmissionRefusal(undefined);
                    setStale(false);
                    setSubmitted(undefined);
                    setQuote(result);
                  }
                }}
              >
                Review deposit
              </Button>
            </WalletAction>
          </>
        ) : null}

        {stage === 'review' && quote && expiry ? (
          <div className="liquidity-deposit-review">
            <div className="liquidity-review-assets" role="group" aria-label="Deposit amounts">
              <div>
                <span>{baseSymbol}</span>
                <strong>{formatExact(quote.maxBaseAmount, baseBalance?.decimals)}</strong>
              </div>
              <div>
                <span>{quoteSymbol}</span>
                <strong>{formatExact(quote.maxQuoteAmount, quoteBalance?.decimals)}</strong>
              </div>
            </div>
            <div className="liquidity-review-summary">
              <DataList
                variant="summary"
                items={[
                  {
                    label: 'LP tokens',
                    value: (
                      <span title={`${formatExact(quote.expectedLpOut)} LP`}>
                        ≈ {formatEstimate(quote.expectedLpOut)} LP
                      </span>
                    ),
                  },
                  { label: 'Slippage', value: `${quote.slippageBps / 100}%` },
                  expiry.item,
                ]}
              />
            </div>
            {!isZeroAmount(quote.expectedBaseRefund) || !isZeroAmount(quote.expectedQuoteRefund) ? (
              <div className="liquidity-review-adjustment">
                <p>Pool price changed. Match the updated amounts to reduce unused tokens.</p>
                <Button
                  variant="outline"
                  loading={requestQuote.pending}
                  disabled={busy || accessUnavailable || pause.paused || !walletReady}
                  onClick={async () => {
                    const updated = await requestQuote.perform({
                      base: quote.expectedBaseAmount,
                      quote: quote.expectedQuoteAmount,
                    });
                    if (updated) {
                      setInput({
                        side: input.side,
                        amount: input.side === 'base' ? updated.maxBaseAmount : updated.maxQuoteAmount,
                      });
                      requestDeposit.clearError();
                      setStale(false);
                      setQuote(updated);
                    }
                  }}
                >
                  Match pool price
                </Button>
              </div>
            ) : null}
            {requestQuote.error ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {requestQuote.error.message}
              </Banner>
            ) : null}
            <details className="liquidity-deposit-details">
              <summary>Deposit details</summary>
              <DataList
                variant="summary"
                items={[
                  ...(isZeroAmount(quote.expectedBaseRefund)
                    ? []
                    : [
                        {
                          label: `Deposit ${baseSymbol}`,
                          value: `${formatExact(quote.expectedBaseAmount)} ${baseSymbol}`,
                        },
                      ]),
                  ...(isZeroAmount(quote.expectedQuoteRefund)
                    ? []
                    : [
                        {
                          label: `Deposit ${quoteSymbol}`,
                          value: `${formatExact(quote.expectedQuoteAmount)} ${quoteSymbol}`,
                        },
                      ]),
                  { label: 'Expected LP', value: `${formatExact(quote.expectedLpOut)} LP` },
                  { label: 'Minimum LP', value: `${formatExact(quote.minLpOut)} LP` },
                  {
                    label: 'Price range',
                    value: (
                      <>
                        {formatExact(quote.minRatio)}–{formatExact(quote.maxRatio)}
                        <small>
                          {quoteSymbol} per {baseSymbol}
                        </small>
                      </>
                    ),
                  },
                  ...(isZeroAmount(quote.expectedBaseRefund)
                    ? []
                    : [
                        {
                          label: `Unused ${baseSymbol}`,
                          value: `${formatExact(quote.expectedBaseRefund)} ${baseSymbol}`,
                        },
                      ]),
                  ...(isZeroAmount(quote.expectedQuoteRefund)
                    ? []
                    : [
                        {
                          label: `Unused ${quoteSymbol}`,
                          value: `${formatExact(quote.expectedQuoteRefund)} ${quoteSymbol}`,
                        },
                      ]),
                  ...(quote.initialMinimumLp === null
                    ? []
                    : [
                        {
                          label: 'Locked in the pool permanently',
                          value: `${formatExact(quote.initialMinimumLp)} LP`,
                        },
                      ]),
                  {
                    label: 'Settles by',
                    value: formatDateTime(quote.settlementDeadline),
                  },
                ]}
              />
            </details>

            <WalletAction
              className="w-full"
              aria-label="Connect wallet to request a deposit"
              disabled={requestDeposit.pending}
            >
              <Button
                className="w-full"
                loading={requestDeposit.pending}
                disabled={
                  busy ||
                  accessUnavailable ||
                  expiry.expired ||
                  stale ||
                  unresolvedRequestId !== undefined ||
                  pause.paused ||
                  lacksPoolAccess(requestQuote.error) ||
                  lacksPoolAccess(requestDeposit.error)
                }
                onClick={async () => {
                  const request = await requestDeposit.perform(quote);
                  if (!request) return;
                  focusNextStage.current = true;
                  setQuote(undefined);
                  setSubmitted(request);
                  onSubmitted(request);
                }}
              >
                Request deposit
              </Button>
            </WalletAction>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                focusNextStage.current = true;
                setQuote(undefined);
                requestDeposit.clearError();
              }}
            >
              Edit amounts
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
          error={tracked ? undefined : requestDeposit.error}
          stale={stale}
          unresolved={unconfirmed}
          submitted={tracked}
        />
        {stage === 'receipt' && sentRequest.error ? (
          <RefreshFailure error={sentRequest.error} onRetry={sentRequest.reload} />
        ) : null}
        {(submitted || sentRequest.data || unresolvedRequestId) && onViewActivity ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => onViewActivity(sentRequestId ?? submitted?.requestId ?? unresolvedRequestId)}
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
            New deposit
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

function DepositAmount({
  symbol,
  value,
  balance,
  disabled,
  error,
  onChange,
  onMax,
}: {
  symbol: string;
  value: string;
  balance: TokenBalance | undefined;
  disabled: boolean;
  error: string | undefined;
  onChange: (value: string) => void;
  onMax: (() => void) | undefined;
}) {
  return (
    <div className="liquidity-amount-panel">
      <TextControl
        label={`Deposit ${symbol}`}
        value={value}
        inputMode="decimal"
        placeholder="0.00"
        controlClassName="liquidity-amount-input"
        disabled={disabled}
        error={error}
        onChange={(event) => onChange(event.target.value)}
        hint={
          <>
            <span className="sr-only">{amountFormatHelp(balance?.decimals)}</span>
            {balance ? (
              <span className="flex items-center justify-between gap-2">
                <span>
                  {formatExact(balance.available, balance.decimals)} {balance.symbol} available
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-auto px-1 py-0 text-xs"
                  aria-label={`Max ${symbol}`}
                  disabled={disabled || !onMax}
                  onClick={onMax}
                >
                  Max
                </Button>
              </span>
            ) : null}
          </>
        }
      />
    </div>
  );
}
