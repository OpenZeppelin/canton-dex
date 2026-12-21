import type { DepositPreparation, DepositQuote, DepositQuoteInput, DexClient, PoolSummary } from '@canton-dex/client';
import { approveCip103LiquidityRequest } from '@canton-dex/client/wallets';
import { isPositiveDecimal, isQuantized } from '@canton-dex/shared';
import { Button, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner } from '../../app/async';
import { SnapKeyIndexField } from '../../app/SnapKeyIndexField';
import { parseSnapKeyIndex, toError } from '../../app/helpers';
import {
  DEFAULT_TOLERANCE_BPS,
  focusShownElement,
  formatBasisPoints,
  getBalance,
  getBalanceError,
  type PoolBalances,
} from './helpers';
import { LocalTime } from '../../app/LocalTime';
import { RequestResult } from './RequestResult';
import { TolerancePicker } from './TolerancePicker';
import { useLiquidityRequest, type LiquidityRequestFlow } from './useLiquidityRequest';

const quoteDelayMs = 300;

function createDepositFlow({ depositRequests }: DexClient): LiquidityRequestFlow<DepositQuote, DepositPreparation> {
  return {
    kind: 'deposit',
    prepare: depositRequests.prepareDeposit,
    signSnap: (wallet, ...signing) => wallet.signDeposit(...signing),
    submit: depositRequests.submitDeposit,
    approveCip103: (wallet, preparation, reviewed, ...liquidityRequest) =>
      approveCip103LiquidityRequest(wallet, { kind: 'deposit', preparation, reviewed }, ...liquidityRequest),
    reconcile: depositRequests.reconcileDeposit,
    requoteCodes: ['DEPOSIT_REJECTED', 'DEPOSIT_QUOTE_CHANGED'],
  };
}

export function DepositTicket({
  client,
  balances,
  pool,
  spotPrice,
  canDeposit,
  statusId,
  onFinished,
}: {
  client: DexClient;
  balances: PoolBalances;
  pool: PoolSummary;
  spotPrice: string | null;
  canDeposit: boolean;
  statusId: string;
  onFinished: () => void;
}) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const { poolId, baseSymbol, quoteSymbol, baseDecimals, quoteDecimals } = pool;
  const [input, setInput] = useState<{ side: DepositQuoteInput['side']; amount: string }>({ side: 'base', amount: '' });
  const [toleranceBps, setToleranceBps] = useState(DEFAULT_TOLERANCE_BPS);
  const [quote, setQuote] = useState<DepositQuote>();
  const [quoteError, setQuoteError] = useState<Error>();
  const [reviewing, setReviewing] = useState(false);
  const [keyIndexText, setKeyIndexText] = useState('0');
  const keyIndex = parseSnapKeyIndex(keyIndexText);
  const liquidityRequest = useLiquidityRequest(client, createDepositFlow(client), pool, onFinished);
  const { pendingId, recorded } = liquidityRequest;
  const recordedId = recorded?.requestId;
  const amount = input.amount.trim();
  const validAmount =
    isPositiveDecimal(amount) && isQuantized(amount, input.side === 'base' ? baseDecimals : quoteDecimals);
  const needsQuote = canDeposit && validAmount && !pendingId && !recordedId && !reviewing;
  const balanceError =
    quote &&
    (getBalanceError(getBalance(balances, pool.baseAdmin, baseSymbol), quote.baseAmount, baseSymbol) ??
      getBalanceError(getBalance(balances, pool.quoteAdmin, quoteSymbol), quote.quoteAmount, quoteSymbol));
  const covered = balances !== 'unavailable' && !balanceError;
  const canReview = needsQuote && !!quote && covered;
  const canAuthorize =
    covered &&
    canDeposit &&
    liquidityRequest.canAuthorize &&
    (!liquidityRequest.needsKeyIndex || keyIndex !== undefined);

  useEffect(() => {
    if (!needsQuote) return;
    const controller = new AbortController();
    // The deposit API names the tolerance `slippageBps`.
    const requested = { poolId, side: input.side, amount, slippageBps: toleranceBps };
    const timer = setTimeout(() => {
      void client.depositRequests
        .quoteDeposit(requested, { signal: controller.signal })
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
  }, [client, poolId, input, amount, toleranceBps, needsQuote]);

  useEffect(() => {
    if (reviewing || pendingId || recordedId) focusShownElement(heading.current);
  }, [reviewing, pendingId, recordedId]);

  function onEditAmounts() {
    setReviewing(false);
    setQuote(undefined);
    setQuoteError(undefined);
    liquidityRequest.reset();
  }

  function editAmount(name: keyof typeof amounts, value: string) {
    onEditAmounts();
    setInput({ side: name === 'baseAmount' ? 'base' : 'quote', amount: value });
  }

  const amounts = {
    baseAmount: input.side === 'base' ? input.amount : (quote?.baseAmount ?? ''),
    quoteAmount: input.side === 'quote' ? input.amount : (quote?.quoteAmount ?? ''),
  };
  const fields = [
    { name: 'baseAmount', side: 'base', symbol: baseSymbol, decimals: baseDecimals },
    { name: 'quoteAmount', side: 'quote', symbol: quoteSymbol, decimals: quoteDecimals },
  ] as const;
  let title = 'Deposit request';
  let panel;
  if (pendingId) {
    panel = (
      <>
        <p role="status">Waiting for Canton to confirm that your funds are locked.</p>
        <p className="pool-caption">
          If Canton records no deposit by the settlement deadline, the request expires and you can review a new quote.
        </p>
        <LoadingButton loading={liquidityRequest.pending} onClick={() => void liquidityRequest.checkStatus()}>
          Check status
        </LoadingButton>
      </>
    );
  } else if (recorded) {
    panel = (
      <div role="status" className="grid gap-3 text-sm">
        <RequestResult kind="deposit" result={recorded.result} pool={pool} />
        <details>
          <summary className="cursor-pointer">Request reference</summary>
          <code className="break-all text-xs">{recorded.requestId}</code>
        </details>
        {!liquidityRequest.following && (
          <Button
            variant="outline"
            onClick={() => {
              editAmount('baseAmount', '');
            }}
          >
            New deposit
          </Button>
        )}
      </div>
    );
  } else if (reviewing && quote) {
    title = 'Review deposit';
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (canAuthorize) void liquidityRequest.authorize(quote, keyIndex);
        }}
      >
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 text-sm tabular-nums [&>dt]:text-muted-foreground [&>dd]:wrap-anywhere [&>dd]:text-right [&>dd]:font-medium">
          <dt>Maximum {baseSymbol}</dt>
          <dd>{`${quote.baseAmount} ${baseSymbol}`}</dd>
          <dt>Maximum {quoteSymbol}</dt>
          <dd>{`${quote.quoteAmount} ${quoteSymbol}`}</dd>
          <dt>Expected LP</dt>
          <dd>{quote.expectedLpAmount} LP</dd>
          <dt>Minimum LP</dt>
          <dd>{quote.minLpOut} LP</dd>
          <dt>Slippage tolerance</dt>
          <dd>{formatBasisPoints(quote.input.slippageBps)}</dd>
          <dt>Price range</dt>
          <dd>{`${quote.minRatio}–${quote.maxRatio} ${quoteSymbol} per ${baseSymbol}`}</dd>
          <dt>Settlement deadline</dt>
          <dd>
            <LocalTime time={quote.settlementDeadline} />
          </dd>
        </dl>
        {liquidityRequest.needsKeyIndex && (
          <SnapKeyIndexField value={keyIndexText} disabled={liquidityRequest.pending} onChange={setKeyIndexText} />
        )}
        {canDeposit && !liquidityRequest.canAuthorize && !liquidityRequest.requiresQuote && (
          <ActionNotice>Connect the wallet for your verified party to sign.</ActionNotice>
        )}
        <LoadingButton type="submit" loading={liquidityRequest.pending} disabled={!canAuthorize}>
          Sign deposit request
        </LoadingButton>
        <Button type="button" variant="outline" disabled={liquidityRequest.pending} onClick={onEditAmounts}>
          Edit amounts
        </Button>
      </form>
    );
  } else {
    title = 'Deposit';
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (canReview) setReviewing(true);
        }}
      >
        <div className="grid gap-3">
          {fields.map(({ name, side, symbol, decimals }) => {
            const id = `${headingId}-${name}`;
            const invalid = input.side === side && input.amount !== '' && !validAmount;
            return (
              <div key={name} className="liquidity-amount-panel">
                <Label htmlFor={id}>Deposit {symbol}</Label>
                <Input
                  id={id}
                  value={amounts[name]}
                  inputMode="decimal"
                  placeholder="0.00"
                  className="liquidity-amount-input"
                  disabled={liquidityRequest.pending}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? `${id}-error` : undefined}
                  onChange={(event) => {
                    editAmount(name, event.target.value);
                  }}
                />
                {invalid && (
                  <p className="text-xs text-destructive" id={`${id}-error`}>
                    Enter a positive amount with at most {decimals} decimal places.
                  </p>
                )}
              </div>
            );
          })}
        </div>
        {spotPrice !== null && (
          <p className="pool-caption wrap-anywhere text-center tabular-nums">
            1 {pool.baseSymbol} = {spotPrice} {pool.quoteSymbol}
          </p>
        )}
        <TolerancePicker
          toleranceBps={toleranceBps}
          disabled={liquidityRequest.pending}
          onChange={(preset) => {
            onEditAmounts();
            setToleranceBps(preset);
          }}
        />
        <LoadingButton
          type="submit"
          loading={needsQuote && !quote && !quoteError}
          disabled={!canReview}
          aria-describedby={canDeposit ? undefined : statusId}
        >
          Review deposit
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
      <ErrorBanner error={quoteError ?? liquidityRequest.error} title="Deposit request failed" size="compact" />
      <ErrorBanner error={liquidityRequest.followError} title="Could not check the request" size="compact" />
    </>
  );
}
