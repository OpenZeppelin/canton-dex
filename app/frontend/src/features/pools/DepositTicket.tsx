import type { DepositPreparation, DepositQuote, DepositQuoteInput, DexClient, PoolSummary } from '@canton-dex/client';
import { approveCip103LiquidityRequest, isKeyIndex, MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { isLiquidityBps, isPositiveDecimal, isQuantized, MAX_LIQUIDITY_BPS } from '@canton-dex/shared';
import {
  Button,
  Input,
  Label,
  LoadingButton,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { ErrorBanner } from '../../app/async';
import { toError } from '../../app/helpers';
import { focusShownElement } from './helpers';
import { LocalTime } from './LocalTime';
import { RequestResult } from './RequestResult';
import { useLiquidityRequest, type LiquidityRequestFlow } from './useLiquidityRequest';

const defaultSlippageBps = '50';
const quoteDelayMs = 300;
const formatSlippage = (bps: number) => `${String(bps)} bps (${String(bps / 100)}%)`;

function createDepositFlow({ depositRequests }: DexClient): LiquidityRequestFlow<DepositQuote, DepositPreparation> {
  return {
    kind: 'deposit',
    prepare: depositRequests.prepareDeposit,
    signSnap: (wallet, ...signing) => wallet.signDeposit(...signing),
    submit: depositRequests.submitDeposit,
    approveCip103: (wallet, preparation, reviewed, ...approval) =>
      approveCip103LiquidityRequest(wallet, { kind: 'deposit', preparation, reviewed }, ...approval),
    reconcile: depositRequests.reconcileDeposit,
    requoteCodes: ['DEPOSIT_REJECTED', 'DEPOSIT_QUOTE_CHANGED'],
  };
}

export function DepositTicket({
  client,
  pool,
  spotPrice,
  canDeposit,
  statusId,
  onFinished,
}: {
  client: DexClient;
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
  const [slippage, setSlippage] = useState(defaultSlippageBps);
  const [quote, setQuote] = useState<DepositQuote>();
  const [quoteError, setQuoteError] = useState<Error>();
  const [reviewing, setReviewing] = useState(false);
  const [keyIndex, setKeyIndex] = useState('0');
  const approval = useLiquidityRequest(client, createDepositFlow(client), poolId, onFinished);
  const { pendingId, recorded } = approval;
  const recordedId = recorded?.requestId;
  const amount = input.amount.trim();
  const validAmount =
    isPositiveDecimal(amount) && isQuantized(amount, input.side === 'base' ? baseDecimals : quoteDecimals);
  const validSlippage = /^\d+$/.test(slippage) && isLiquidityBps(Number(slippage));
  const needsQuote = canDeposit && validAmount && validSlippage && !pendingId && !recordedId && !reviewing;
  const canSign =
    canDeposit && approval.canSign && (!approval.needsKeyIndex || (keyIndex !== '' && isKeyIndex(Number(keyIndex))));

  useEffect(() => {
    if (!needsQuote) return;
    const controller = new AbortController();
    const requested = { poolId, side: input.side, amount, slippageBps: Number(slippage) };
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
  }, [client, poolId, input, amount, slippage, needsQuote]);

  useEffect(() => {
    if (reviewing || pendingId || recordedId) focusShownElement(heading.current);
  }, [reviewing, pendingId, recordedId]);

  function onEditAmounts() {
    setReviewing(false);
    setQuote(undefined);
    setQuoteError(undefined);
    approval.reset();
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
        <LoadingButton loading={approval.pending} onClick={() => void approval.perform()}>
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
        {!approval.following && (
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
          if (canSign) void approval.perform(quote, Number(keyIndex));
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
          <dt>Maximum slippage</dt>
          <dd>{formatSlippage(quote.input.slippageBps)}</dd>
          <dt>Price range</dt>
          <dd>{`${quote.minRatio}–${quote.maxRatio} ${quoteSymbol} per ${baseSymbol}`}</dd>
          <dt>Settlement deadline</dt>
          <dd>
            <LocalTime time={quote.settlementDeadline} />
          </dd>
        </dl>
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
        {canDeposit && !approval.canSign && !approval.requiresQuote && (
          <p className="pool-caption">Connect the wallet for your verified party to sign.</p>
        )}
        <LoadingButton type="submit" loading={approval.pending} disabled={!canSign}>
          Sign deposit request
        </LoadingButton>
        <Button type="button" variant="outline" disabled={approval.pending} onClick={onEditAmounts}>
          Edit amounts
        </Button>
      </form>
    );
  } else {
    title = 'Amounts';
    panel = (
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          if (needsQuote && quote) setReviewing(true);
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
                  disabled={approval.pending}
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
        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <Label htmlFor={`${headingId}-slippage`}>Maximum slippage (bps)</Label>
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger type="button" className="info-hint" aria-label="About basis points">
                  i
                </TooltipTrigger>
                <TooltipContent className="max-w-64">
                  A basis point (bps) is one hundredth of a percent: 100 bps is 1%. The deposit settles only while the
                  pool price stays within this distance of the quoted price, and returns at least the expected LP less
                  this share.
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <Input
            id={`${headingId}-slippage`}
            value={slippage}
            inputMode="numeric"
            aria-invalid={!validSlippage}
            aria-describedby={`${headingId}-slippage-hint`}
            onChange={(event) => {
              onEditAmounts();
              setSlippage(event.target.value);
            }}
          />
          <p id={`${headingId}-slippage-hint`} className={validSlippage ? 'pool-caption' : 'text-xs text-destructive'}>
            {validSlippage
              ? formatSlippage(Number(slippage))
              : `Enter a whole number from 0 to ${String(MAX_LIQUIDITY_BPS)}.`}
          </p>
        </div>
        <LoadingButton
          type="submit"
          loading={needsQuote && !quote && !quoteError}
          disabled={!needsQuote || !quote}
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
      <ErrorBanner error={quoteError ?? approval.error} title="Deposit request failed" size="compact" />
      <ErrorBanner error={approval.followError} title="Could not check the request" size="compact" />
    </>
  );
}
