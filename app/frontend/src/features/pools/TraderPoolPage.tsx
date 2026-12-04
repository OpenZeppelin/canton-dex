import type { PoolSummary } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef } from 'react';
import { DepositTicket } from './DepositTicket';
import { TokenPair } from './TokenPair';
import type { RecordDepositRequest } from './useRecordDepositRequest';

export function TraderPoolPage({
  pool,
  spotPrice,
  canDeposit,
  accessLabel,
  recordDepositRequest,
  onBack,
}: {
  pool: PoolSummary;
  spotPrice: string | null;
  canDeposit: boolean;
  accessLabel: string;
  recordDepositRequest: RecordDepositRequest;
  onBack: () => void;
}) {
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
              <span className="pool-caption">Current price</span>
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
        <DepositTicket
          pool={pool}
          spotPrice={spotPrice}
          canDeposit={canDeposit}
          accessStatusId={accessStatusId}
          recordDepositRequest={recordDepositRequest}
        />
      </div>
    </section>
  );
}
