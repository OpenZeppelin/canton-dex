import type { DexClient, PoolSummary, WithdrawalPreparation, WithdrawalQuote } from '@canton-dex/client';
import { approveCip103LiquidityRequest } from '@canton-dex/client/wallets';
import { DAML_DECIMAL_PLACES, decimalToUnits, isPositiveDecimal, isQuantized } from '@canton-dex/shared';
import { Button, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner } from '../../app/async';
import { SnapKeyIndexField } from '../../app/SnapKeyIndexField';
import { parseSnapKeyIndex, toError } from '../../app/helpers';
import { DefinitionList } from './DefinitionList';
import {
  DEFAULT_TOLERANCE_BPS,
  focusShownElement,
  formatBasisPoints,
  getBalance,
  getBalanceError,
  type PoolBalances,
  type PositionRead,
} from './helpers';
import { LocalTime } from '../../app/LocalTime';
import { RequestResult } from './RequestResult';
import { TolerancePicker } from './TolerancePicker';
import { useLiquidityRequest, type LiquidityRequestFlow } from './useLiquidityRequest';

const quoteDelayMs = 300;

function createWithdrawalFlow({
  withdrawalRequests,
}: DexClient): LiquidityRequestFlow<WithdrawalQuote, WithdrawalPreparation> {
  return {
    kind: 'withdrawal',
    prepare: withdrawalRequests.prepareWithdrawal,
    signSnap: (wallet, ...signing) => wallet.signWithdrawal(...signing),
    submit: withdrawalRequests.submitWithdrawal,
    approveCip103: (wallet, preparation, reviewed, ...liquidityRequest) =>
      approveCip103LiquidityRequest(wallet, { kind: 'withdrawal', preparation, reviewed }, ...liquidityRequest),
    reconcile: withdrawalRequests.reconcileWithdrawal,
    requoteCodes: ['WITHDRAWAL_REJECTED', 'WITHDRAWAL_QUOTE_CHANGED'],
  };
}

/**
 * The LP amount a trader redeems, the venue's quote of its payouts and the least each may pay, and the wallet
 * signature that locks the LP tokens for settlement.
 */
export function WithdrawTicket({
  client,
  balances,
  pool,
  positionRead,
  canWithdraw,
  statusId,
  onFinished,
}: {
  client: DexClient;
  balances: PoolBalances;
  pool: PoolSummary;
  positionRead: PositionRead;
  canWithdraw: boolean;
  statusId: string;
  onFinished: () => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const inputId = `${headingId}-lp`;
  const { poolId, baseSymbol, quoteSymbol } = pool;
  const [lpAmount, setLpAmount] = useState('');
  const [toleranceBps, setToleranceBps] = useState(DEFAULT_TOLERANCE_BPS);
  const [quote, setQuote] = useState<WithdrawalQuote>();
  const [quoteError, setQuoteError] = useState<Error>();
  const [reviewing, setReviewing] = useState(false);
  const [keyIndexText, setKeyIndexText] = useState('0');
  const keyIndex = parseSnapKeyIndex(keyIndexText);
  const liquidityRequest = useLiquidityRequest(client, createWithdrawalFlow(client), poolId, onFinished);
  const { pendingId, recorded } = liquidityRequest;
  const recordedId = recorded?.requestId;
  const position = positionRead.outcome === 'current' ? positionRead.position : undefined;
  // Known only while the last read is current, so neither Max nor the limit uses a stale position.
  const lpAvailable = positionRead.outcome === 'current' ? (position?.lpAvailable ?? '0') : undefined;
  const amount = lpAmount.trim();
  const isWellFormed = isPositiveDecimal(amount) && isQuantized(amount, DAML_DECIMAL_PLACES);
  const balance = getBalance(balances, pool.lpAdmin, pool.lpSymbol);
  const maximum =
    typeof balance !== 'string' && lpAvailable && decimalToUnits(balance.largestUnlocked) < decimalToUnits(lpAvailable)
      ? balance.largestUnlocked
      : lpAvailable;
  const exceedsAvailable =
    isWellFormed && lpAvailable !== undefined && decimalToUnits(amount) > decimalToUnits(lpAvailable);
  const invalid = amount !== '' && (!isWellFormed || exceedsAvailable);
  const limit = lpAvailable === undefined ? '' : ` up to ${lpAvailable} LP`;
  // A request needs a known balance: an amount checked only for its form could exceed it.
  const balanceError = isWellFormed && !exceedsAvailable && getBalanceError(balance, amount, 'LP');
  const valid =
    isWellFormed && lpAvailable !== undefined && !exceedsAvailable && !balanceError && balance !== 'unavailable';
  const needsQuote = canWithdraw && valid && !pendingId && !recordedId && !reviewing;
  const canAuthorize =
    valid &&
    canWithdraw &&
    liquidityRequest.canAuthorize &&
    (!liquidityRequest.needsKeyIndex || keyIndex !== undefined);

  useEffect(() => {
    if (!needsQuote) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void client.withdrawalRequests
        .quoteWithdrawal({ poolId, lpAmount: amount, toleranceBps }, { signal: controller.signal })
        .then((result) => {
          if (!controller.signal.aborted) setQuote(result);
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted) setQuoteError(toError(cause));
        });
    }, quoteDelayMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, poolId, amount, toleranceBps, needsQuote]);

  useEffect(() => {
    if (reviewing || pendingId || recordedId) focusShownElement(heading.current);
  }, [reviewing, pendingId, recordedId]);

  function editTerms(change: () => void) {
    change();
    setReviewing(false);
    setQuote(undefined);
    setQuoteError(undefined);
    liquidityRequest.reset();
  }

  const payouts =
    quote &&
    ([
      ['You receive about', `${quote.baseAmount} ${baseSymbol} + ${quote.quoteAmount} ${quoteSymbol}`],
      ['At least', `${quote.minBaseOut} ${baseSymbol} + ${quote.minQuoteOut} ${quoteSymbol}`],
    ] as const);
  let title = 'Withdraw';
  let panel;
  if (pendingId) {
    panel = (
      <>
        <p role="status">Waiting for Canton to confirm that your LP tokens are locked.</p>
        <p className="pool-caption">
          If Canton records no withdrawal by the settlement deadline, the request expires and you can review a new
          quote.
        </p>
        <LoadingButton loading={liquidityRequest.pending} onClick={() => void liquidityRequest.checkStatus()}>
          Check status
        </LoadingButton>
      </>
    );
  } else if (recorded) {
    panel = (
      <div role="status" className="grid gap-3 text-sm">
        <RequestResult kind="withdrawal" result={recorded.result} pool={pool} />
        <details>
          <summary className="cursor-pointer">Request reference</summary>
          <code className="break-all text-xs">{recorded.requestId}</code>
        </details>
        {!liquidityRequest.following && (
          <Button
            variant="outline"
            onClick={() => {
              editTerms(() => {
                setLpAmount('');
              });
            }}
          >
            New withdrawal
          </Button>
        )}
      </div>
    );
  } else if (reviewing && quote && payouts) {
    title = 'Review withdrawal';
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (canAuthorize) void liquidityRequest.authorize(quote, keyIndex);
        }}
      >
        <DefinitionList
          valueClassName="tabular-nums"
          rows={[
            ['Redeem', `${quote.input.lpAmount} LP`],
            ...payouts,
            ['Tolerance', formatBasisPoints(quote.input.toleranceBps)],
            ['Settlement deadline', <LocalTime key="deadline" time={quote.settlementDeadline} />],
          ]}
        />
        {liquidityRequest.needsKeyIndex && (
          <SnapKeyIndexField value={keyIndexText} disabled={liquidityRequest.pending} onChange={setKeyIndexText} />
        )}
        {canWithdraw && !liquidityRequest.canAuthorize && !liquidityRequest.requiresQuote && (
          <ActionNotice>Connect the wallet for your verified party to sign.</ActionNotice>
        )}
        <LoadingButton type="submit" loading={liquidityRequest.pending} disabled={!canAuthorize}>
          Sign withdrawal request
        </LoadingButton>
        <Button
          type="button"
          variant="outline"
          disabled={liquidityRequest.pending}
          onClick={() => {
            editTerms(() => undefined);
          }}
        >
          Edit amount
        </Button>
      </form>
    );
  } else {
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (needsQuote && quote) setReviewing(true);
        }}
      >
        <div className="liquidity-amount-panel">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={inputId}>Redeem LP tokens</Label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={
                !position ||
                balance === 'unavailable' ||
                !maximum ||
                !isPositiveDecimal(maximum) ||
                liquidityRequest.pending
              }
              onClick={() => {
                editTerms(() => {
                  if (maximum) setLpAmount(maximum);
                });
              }}
            >
              Max
            </Button>
          </div>
          <Input
            id={inputId}
            value={lpAmount}
            inputMode="decimal"
            placeholder="0.00"
            className="liquidity-amount-input"
            disabled={liquidityRequest.pending}
            aria-invalid={invalid}
            aria-describedby={invalid ? `${inputId}-error` : undefined}
            onChange={(event) => {
              editTerms(() => {
                setLpAmount(event.target.value);
              });
            }}
          />
          <span className="pool-caption tabular-nums">
            {lpAvailable === undefined ? 'Available LP unknown' : `${lpAvailable} LP available`}
          </span>
          {invalid && (
            <p className="text-xs text-destructive" id={`${inputId}-error`}>
              Enter a positive amount{limit} with at most {DAML_DECIMAL_PLACES} decimal places.
            </p>
          )}
        </div>
        <TolerancePicker
          toleranceBps={toleranceBps}
          disabled={liquidityRequest.pending}
          onChange={(preset) => {
            editTerms(() => {
              setToleranceBps(preset);
            });
          }}
        />
        {needsQuote && payouts && <DefinitionList label="Estimate" valueClassName="tabular-nums" rows={payouts} />}
        <LoadingButton
          type="submit"
          loading={needsQuote && !quote && !quoteError}
          disabled={!needsQuote || !quote}
          aria-describedby={canWithdraw ? undefined : statusId}
        >
          Review withdrawal
        </LoadingButton>
      </form>
    );
  }
  return (
    <>
      <h2 id={headingId} ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {panel}
      {!pendingId && !recorded && balanceError && (
        <p role="alert" className="text-xs text-destructive">
          {balanceError}
        </p>
      )}
      <ErrorBanner error={quoteError ?? liquidityRequest.error} title="Withdrawal request failed" size="compact" />
      <ErrorBanner error={liquidityRequest.followError} title="Could not check the request" size="compact" />
    </>
  );
}
