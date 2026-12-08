import type { DexClient, PoolSummary, WithdrawalPreparation, WithdrawalQuote } from '@canton-dex/client';
import { approveCip103Withdrawal, isKeyIndex, MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { DAML_DECIMAL_PLACES, decimalToUnits, isPositiveDecimal, isQuantized } from '@canton-dex/shared';
import { Button, Card, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { ErrorBanner } from '../../app/async';
import { toError } from '../../app/helpers';
import { DefinitionList } from './DefinitionList';
import { formatTolerance, TOLERANCE_PRESETS_BPS, type PositionRead } from './helpers';
import { useLiquidityRequest, type LiquidityRequestFlow } from './useLiquidityRequest';

const DEFAULT_TOLERANCE_BPS = 50;
const quoteDelayMs = 300;

function createWithdrawalFlow({
  withdrawalRequests,
}: DexClient): LiquidityRequestFlow<WithdrawalQuote, WithdrawalPreparation> {
  return {
    kind: 'withdrawal',
    prepare: withdrawalRequests.prepareWithdrawal,
    signSnap: (wallet, ...signing) => wallet.signWithdrawal(...signing),
    submit: withdrawalRequests.submitWithdrawal,
    approveCip103: (...approval) => approveCip103Withdrawal(...approval),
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
  pool,
  positionRead,
  canWithdraw,
  accessStatusId,
}: {
  client: DexClient;
  pool: PoolSummary;
  positionRead: PositionRead;
  canWithdraw: boolean;
  accessStatusId: string;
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
  const [keyIndex, setKeyIndex] = useState('0');
  const approval = useLiquidityRequest(client, createWithdrawalFlow(client), poolId);
  const { pendingId, confirmedId } = approval;
  const position = positionRead.outcome === 'current' ? positionRead.position : undefined;
  // Known only while the last read is current, so neither Max nor the limit uses a stale position.
  const lpAvailable = positionRead.outcome === 'current' ? (position?.lpAvailable ?? '0') : undefined;
  const amount = lpAmount.trim();
  const isWellFormed = isPositiveDecimal(amount) && isQuantized(amount, DAML_DECIMAL_PLACES);
  const exceedsAvailable =
    isWellFormed && lpAvailable !== undefined && decimalToUnits(amount) > decimalToUnits(lpAvailable);
  const invalid = amount !== '' && (!isWellFormed || exceedsAvailable);
  const limit = lpAvailable === undefined ? '' : ` up to ${lpAvailable} LP`;
  // A request needs a known balance: an amount checked only for its form could exceed it.
  const valid = isWellFormed && lpAvailable !== undefined && !exceedsAvailable;
  const needsQuote = canWithdraw && valid && !pendingId && !confirmedId && !reviewing;
  const canSign =
    canWithdraw && approval.canSign && (!approval.needsKeyIndex || (keyIndex !== '' && isKeyIndex(Number(keyIndex))));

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
    if (reviewing || pendingId || confirmedId) heading.current?.focus();
  }, [reviewing, pendingId, confirmedId]);

  function editTerms(change: () => void) {
    change();
    setReviewing(false);
    setQuote(undefined);
    setQuoteError(undefined);
    approval.reset();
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
        <LoadingButton loading={approval.pending} onClick={() => void approval.perform()}>
          Check status
        </LoadingButton>
      </>
    );
  } else if (confirmedId) {
    panel = (
      <div role="status" className="grid gap-3 text-sm">
        <p>Withdrawal request submitted. LP tokens are locked for settlement.</p>
        <details>
          <summary className="cursor-pointer">Request reference</summary>
          <code className="break-all text-xs">{confirmedId}</code>
        </details>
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
          if (canSign) void approval.perform(quote, Number(keyIndex));
        }}
      >
        <DefinitionList
          valueClassName="tabular-nums"
          rows={[
            ['Redeem', `${quote.input.lpAmount} LP`],
            ...payouts,
            ['Tolerance', formatTolerance(quote.input.toleranceBps)],
            [
              'Settlement deadline',
              <time key="deadline" dateTime={quote.settlementDeadline}>
                {new Date(quote.settlementDeadline).toLocaleString()}
              </time>,
            ],
          ]}
        />
        {approval.needsKeyIndex && (
          <div className="grid gap-2">
            <Label htmlFor={`${headingId}-key`}>Wallet key index</Label>
            <Input
              id={`${headingId}-key`}
              type="number"
              min={0}
              max={MAX_KEY_INDEX}
              value={keyIndex}
              disabled={approval.pending}
              onChange={(event) => {
                setKeyIndex(event.target.value);
              }}
            />
          </div>
        )}
        {canWithdraw && !approval.canSign && !approval.requiresQuote && (
          <p className="pool-caption">Connect the wallet for your verified party to sign.</p>
        )}
        <LoadingButton type="submit" loading={approval.pending} disabled={!canSign}>
          Sign withdrawal request
        </LoadingButton>
        <Button
          type="button"
          variant="outline"
          disabled={approval.pending}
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
              disabled={!position || approval.pending}
              onClick={() => {
                editTerms(() => {
                  if (position) setLpAmount(position.lpAvailable);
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
            disabled={approval.pending}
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
        <fieldset className="grid gap-2">
          <legend className="pool-caption">Tolerance</legend>
          <div className="flex gap-2">
            {TOLERANCE_PRESETS_BPS.map((preset) => (
              <Button
                key={preset}
                type="button"
                size="sm"
                variant={preset === toleranceBps ? 'secondary' : 'ghost'}
                aria-pressed={preset === toleranceBps}
                disabled={approval.pending}
                onClick={() => {
                  editTerms(() => {
                    setToleranceBps(preset);
                  });
                }}
              >
                {formatTolerance(preset)}
              </Button>
            ))}
          </div>
        </fieldset>
        {needsQuote && payouts && <DefinitionList label="Estimate" valueClassName="tabular-nums" rows={payouts} />}
        <LoadingButton
          type="submit"
          loading={needsQuote && !quote && !quoteError}
          disabled={!needsQuote || !quote}
          aria-describedby={canWithdraw ? undefined : accessStatusId}
        >
          Review withdrawal
        </LoadingButton>
      </form>
    );
  }
  return (
    <Card className="liquidity-create-ticket">
      <h2 id={headingId} ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {panel}
      <ErrorBanner error={quoteError ?? approval.error} title="Withdrawal request failed" size="compact" />
    </Card>
  );
}
