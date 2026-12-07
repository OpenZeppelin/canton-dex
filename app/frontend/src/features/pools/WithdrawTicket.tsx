import type { Position } from '@canton-dex/client';
import { DAML_DECIMAL_PLACES, decimalToUnits, isPositiveDecimal, isQuantized } from '@canton-dex/shared';
import { Button, Card, Input, Label } from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { withdrawalsUnavailableMessage } from './helpers';

/** The LP amount a trader wants to redeem. The request itself is not available yet. */
export function WithdrawTicket({ position }: { position: Position | undefined }) {
  const headingId = useId();
  const inputId = `${headingId}-lp`;
  const noteId = `${headingId}-note`;
  const [lpAmount, setLpAmount] = useState('');
  const available = position?.lpAvailable ?? '0';
  const amount = lpAmount.trim();
  const valid =
    isPositiveDecimal(amount) &&
    isQuantized(amount, DAML_DECIMAL_PLACES) &&
    decimalToUnits(amount) <= decimalToUnits(available);
  const invalid = amount !== '' && !valid;

  return (
    <Card className="liquidity-create-ticket">
      <h2 id={headingId}>Withdraw</h2>
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
        }}
      >
        <div className="liquidity-amount-panel">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={inputId}>Redeem LP tokens</Label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!position}
              onClick={() => {
                setLpAmount(available);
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
            aria-invalid={invalid}
            aria-describedby={invalid ? `${inputId}-error` : undefined}
            onChange={(event) => {
              setLpAmount(event.target.value);
            }}
          />
          <span className="pool-caption tabular-nums">{available} LP available</span>
          {invalid && (
            <p className="text-xs text-destructive" id={`${inputId}-error`}>
              Enter a positive amount up to {available} LP with at most {DAML_DECIMAL_PLACES} decimal places.
            </p>
          )}
        </div>
        <Button type="submit" disabled aria-describedby={noteId}>
          Request withdrawal
        </Button>
        <p id={noteId} className="pool-caption text-center">
          {withdrawalsUnavailableMessage}
        </p>
      </form>
    </Card>
  );
}
