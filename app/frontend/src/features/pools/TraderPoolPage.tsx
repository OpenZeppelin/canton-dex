import type { PoolSummary, Position } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef } from 'react';
import { DepositTicket } from './DepositTicket';
import { PositionCard } from './PositionCard';
import { TokenPair } from './TokenPair';
import type { RecordDepositRequest } from './useRecordDepositRequest';
import type { RecordWithdrawalRequest } from './useRecordWithdrawalRequest';
import { WithdrawTicket } from './WithdrawTicket';

/** The trader's positions as read so far: `data` stays undefined until the first read succeeds. */
export interface PositionsRead {
  data: Position[] | undefined;
  error: Error | undefined;
  reload: () => void;
}

export function TraderPoolPage({
  pool,
  spotPrice,
  canDeposit,
  accessLabel,
  positions,
  recordDepositRequest,
  recordWithdrawalRequest,
  onBack,
}: {
  pool: PoolSummary;
  spotPrice: string | null;
  canDeposit: boolean;
  accessLabel: string;
  positions: PositionsRead;
  recordDepositRequest: RecordDepositRequest;
  recordWithdrawalRequest: RecordWithdrawalRequest;
  onBack: () => void;
}) {
  const position = positions.data?.find((candidate) => candidate.poolId === pool.poolId);
  const heading = useRef<HTMLHeadingElement>(null);
  const accessStatusId = useId();
  const poolNameId = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

  return (
    <section className="flex flex-col gap-6">
      <h1 ref={heading} tabIndex={-1} aria-describedby={poolNameId}>
        Set your position
      </h1>
      <div className="liquidity-create-grid">
        <div className="grid gap-6">
          <Card className="min-w-0">
            <CardHeader className="flex-row items-center justify-between gap-3 border-b border-border py-5">
              <h2>Selected pool</h2>
              <Button type="button" variant="ghost" size="sm" onClick={onBack}>
                Change pool
              </Button>
            </CardHeader>
            <CardContent className="grid gap-5">
              <div className="flex items-center gap-3">
                <TokenPair baseSymbol={pool.baseSymbol} quoteSymbol={pool.quoteSymbol} />
                <div className="grid gap-1">
                  <h3 id={poolNameId} className="wrap-anywhere text-[1.1rem]">
                    {pool.name}
                  </h3>
                  <span id={accessStatusId} className="pool-caption">
                    {accessLabel}
                  </span>
                </div>
              </div>
              <div className="grid gap-[0.35rem]">
                <span className="pool-caption">Spot price</span>
                <strong className="flex flex-wrap items-baseline gap-2 wrap-anywhere text-[1.5rem] tabular-nums">
                  {spotPrice ?? 'Unavailable'}
                  {spotPrice !== null && (
                    <small className="pool-caption font-normal">
                      {pool.quoteSymbol} / {pool.baseSymbol}
                    </small>
                  )}
                </strong>
              </div>
            </CardContent>
          </Card>
          <PositionCard
            pool={pool}
            position={position}
            loaded={positions.data !== undefined}
            error={positions.error}
            onRetry={positions.reload}
          />
        </div>
        <div className="grid gap-6">
          <DepositTicket
            pool={pool}
            spotPrice={spotPrice}
            canDeposit={canDeposit}
            accessStatusId={accessStatusId}
            recordDepositRequest={recordDepositRequest}
          />
          <WithdrawTicket
            pool={pool}
            position={position}
            canWithdraw={canDeposit}
            accessStatusId={accessStatusId}
            recordWithdrawalRequest={recordWithdrawalRequest}
          />
        </div>
      </div>
    </section>
  );
}
