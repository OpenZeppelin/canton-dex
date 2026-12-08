import type { PoolReserves, PoolSummary } from '@canton-dex/client';
import {
  DAML_DECIMAL_PLACES,
  LIQUIDITY_SETTLEMENT_WINDOW_MS,
  calculateMinimumPayouts,
  decimalToUnits,
  isPositiveDecimal,
  isQuantized,
  calculateRedemption,
} from '@canton-dex/shared';
import { Button, Card, Input, Label, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useId, useState } from 'react';
import { ErrorBanner, useAction } from '../../app/async';
import { DefinitionList } from './DefinitionList';
import { formatTolerance, TOLERANCE_PRESETS_BPS, type PositionRead } from './helpers';
import type { RecordWithdrawalRequest, WithdrawalRequestConfirmation } from './useRecordWithdrawalRequest';

const DEFAULT_TOLERANCE_BPS = 50;
const MS_PER_MINUTE = 60_000;

/**
 * The LP amount a trader wants to redeem, what it pays at the current reserves and the least it may pay. Without
 * current reserves it shows no estimate, so a failed catalogue read cannot leave one priced at old reserves.
 */
export function WithdrawTicket({
  pool,
  reserves,
  positionRead,
  canWithdraw,
  accessStatusId,
  recordWithdrawalRequest,
}: {
  pool: PoolSummary;
  reserves: PoolReserves | null;
  positionRead: PositionRead;
  canWithdraw: boolean;
  accessStatusId: string;
  recordWithdrawalRequest: RecordWithdrawalRequest;
}) {
  const headingId = useId();
  const inputId = `${headingId}-lp`;
  const [lpAmount, setLpAmount] = useState('');
  const [toleranceBps, setToleranceBps] = useState(DEFAULT_TOLERANCE_BPS);
  const [recorded, setRecorded] = useState<WithdrawalRequestConfirmation>();
  const record = useAction(recordWithdrawalRequest);
  const position = positionRead.outcome === 'current' ? positionRead.position : undefined;
  // Known only while the last read is current, so neither Max, the limit nor the estimate uses a stale position.
  const lpAvailable = positionRead.outcome === 'current' ? (position?.lpAvailable ?? '0') : undefined;
  const amount = lpAmount.trim();
  const isWellFormed = isPositiveDecimal(amount) && isQuantized(amount, DAML_DECIMAL_PLACES);
  const exceedsAvailable =
    isWellFormed && lpAvailable !== undefined && decimalToUnits(amount) > decimalToUnits(lpAvailable);
  const invalid = amount !== '' && (!isWellFormed || exceedsAvailable);
  const limit = lpAvailable === undefined ? '' : ` up to ${lpAvailable} LP`;
  // A request needs a known balance: an amount checked only for its form could exceed it.
  const valid = isWellFormed && lpAvailable !== undefined && !exceedsAvailable;
  const estimate = valid && reserves ? calculateRedemption(reserves, amount, pool) : undefined;
  const minimum = estimate && calculateMinimumPayouts(estimate, toleranceBps, pool);
  const canSubmit = canWithdraw && valid && !record.pending;

  useEffect(() => {
    recorded?.acknowledge();
  }, [recorded]);

  function editTerms(change: () => void) {
    change();
    setRecorded(undefined);
    record.clearError();
  }

  async function submitWithdrawal() {
    if (!canSubmit) return;
    const confirmation = await record.perform({ poolId: pool.poolId, lpAmount: amount, toleranceBps });
    if (confirmation) {
      setLpAmount('');
      setRecorded(confirmation);
    }
  }

  return (
    <Card className="liquidity-create-ticket">
      <h2 id={headingId}>Withdraw</h2>
      <form
        className="grid gap-4"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault();
          void submitWithdrawal();
        }}
      >
        <div className="liquidity-amount-panel">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={inputId}>Redeem LP tokens</Label>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!position || record.pending}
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
            disabled={record.pending}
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
                disabled={record.pending}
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
        {estimate && minimum && (
          <DefinitionList
            label="Estimate"
            valueClassName="tabular-nums"
            rows={[
              [
                'You receive about',
                `${estimate.baseAmount} ${pool.baseSymbol} + ${estimate.quoteAmount} ${pool.quoteSymbol}`,
              ],
              ['At least', `${minimum.baseAmount} ${pool.baseSymbol} + ${minimum.quoteAmount} ${pool.quoteSymbol}`],
              ['Settles within', `${String(LIQUIDITY_SETTLEMENT_WINDOW_MS / MS_PER_MINUTE)} minutes`],
            ]}
          />
        )}
        <ErrorBanner error={record.error} title="Could not record the withdrawal request" size="compact" />
        <LoadingButton
          type="submit"
          loading={record.pending}
          disabled={!canSubmit}
          aria-describedby={canWithdraw ? undefined : accessStatusId}
        >
          Request withdrawal
        </LoadingButton>
        {/* A polite live region without the status role, so the deposit ticket keeps the page's one status. */}
        <div aria-live="polite" aria-atomic="true" className={recorded ? 'text-sm' : 'sr-only'}>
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
