import type { PoolSummary } from '@canton-dex/client';
import { isPositiveDecimal, isQuantized } from '@canton-dex/shared';
import { Card, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useState } from 'react';
import { ErrorBanner, useAction } from '../../app/async';
import type { DepositRequestConfirmation, RecordDepositRequest } from './useRecordDepositRequest';

const emptyAmounts = { baseAmount: '', quoteAmount: '' };

export function DepositTicket({
  pool,
  spotPrice,
  canDeposit,
  accessStatusId,
  recordDepositRequest,
}: {
  pool: PoolSummary;
  spotPrice: string | null;
  canDeposit: boolean;
  accessStatusId: string;
  recordDepositRequest: RecordDepositRequest;
}) {
  const headingId = useId();
  const [amounts, setAmounts] = useState(emptyAmounts);
  const [recorded, setRecorded] = useState<DepositRequestConfirmation>();
  const record = useAction(recordDepositRequest);
  const input = { poolId: pool.poolId, baseAmount: amounts.baseAmount.trim(), quoteAmount: amounts.quoteAmount.trim() };
  const fields = (
    [
      { name: 'baseAmount', symbol: pool.baseSymbol, decimals: pool.baseDecimals },
      { name: 'quoteAmount', symbol: pool.quoteSymbol, decimals: pool.quoteDecimals },
    ] as const
  ).map((field) => ({
    ...field,
    valid: isPositiveDecimal(input[field.name]) && isQuantized(input[field.name], field.decimals),
  }));
  const canSubmit = canDeposit && fields.every(({ valid }) => valid) && !record.pending;

  useEffect(() => {
    recorded?.acknowledge();
  }, [recorded]);

  function editAmount(name: keyof typeof amounts, value: string) {
    setAmounts((current) => ({ ...current, [name]: value }));
    setRecorded(undefined);
    record.clearError();
  }

  async function submitDeposit() {
    if (!canSubmit) return;
    const confirmation = await record.perform(input);
    if (confirmation) {
      setAmounts(emptyAmounts);
      setRecorded(confirmation);
    }
  }

  return (
    <Card className="liquidity-create-ticket">
      <h2 id={headingId}>Amounts</h2>
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          void submitDeposit();
        }}
      >
        <div className="grid gap-3">
          {fields.map(({ name, symbol, decimals, valid }) => {
            const id = `${headingId}-${name}`;
            const invalid = amounts[name] !== '' && !valid;
            return (
              <div key={name} className="liquidity-amount-panel">
                <Label htmlFor={id}>Deposit {symbol}</Label>
                <Input
                  id={id}
                  value={amounts[name]}
                  inputMode="decimal"
                  placeholder="0.00"
                  className="liquidity-amount-input"
                  disabled={record.pending}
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
        <ErrorBanner error={record.error} title="Could not record the deposit request" size="compact" />
        <LoadingButton
          type="submit"
          loading={record.pending}
          disabled={!canSubmit}
          aria-describedby={canDeposit ? undefined : accessStatusId}
        >
          Request deposit
        </LoadingButton>
        <div role="status" className={recorded ? 'text-sm' : 'sr-only'}>
          {recorded && (
            <details>
              <summary className="cursor-pointer">Request reference</summary>
              <code className="break-all text-xs">{recorded.requestId}</code>
            </details>
          )}
        </div>
      </form>
    </Card>
  );
}
