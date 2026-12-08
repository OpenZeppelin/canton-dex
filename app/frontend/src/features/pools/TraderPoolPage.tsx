import type { DexClient, PoolReserves, PoolSummary } from '@canton-dex/client';
import { Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef } from 'react';
import { useAsync } from '../../app/async';
import { DepositTicket } from './DepositTicket';
import { getPositionRead } from './helpers';
import { PositionCard } from './PositionCard';
import { TokenPair } from './TokenPair';
import type { RecordWithdrawalRequest } from './useRecordWithdrawalRequest';
import { WithdrawTicket } from './WithdrawTicket';

export function TraderPoolPage({
  client,
  pool,
  spotPrice,
  reserves,
  canDeposit,
  accessLabel,
  recordWithdrawalRequest,
  onBack,
}: {
  client: DexClient;
  pool: PoolSummary;
  spotPrice: string | null;
  /** The pool's reserves, or null while they are unavailable: unknown to the pool or not read by the last catalogue read. */
  reserves: PoolReserves | null;
  canDeposit: boolean;
  accessLabel: string;
  recordWithdrawalRequest: RecordWithdrawalRequest;
  onBack: () => void;
}) {
  // The page is mounted only while its pool is open, so a reopened pool reads its position afresh.
  const positions = useAsync((signal) => client.positions.listPositions({ signal }), { pollWhile: () => true });
  const positionRead = getPositionRead(positions, pool.poolId);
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
          <PositionCard pool={pool} positionRead={positionRead} onRetry={positions.reload} />
        </div>
        <div className="grid gap-6">
          <DepositTicket
            pool={pool}
            spotPrice={spotPrice}
            canDeposit={canDeposit}
            accessStatusId={accessStatusId}
            client={client}
          />
          <WithdrawTicket
            pool={pool}
            reserves={reserves}
            positionRead={positionRead}
            canWithdraw={canDeposit}
            accessStatusId={accessStatusId}
            recordWithdrawalRequest={recordWithdrawalRequest}
          />
        </div>
      </div>
    </section>
  );
}
