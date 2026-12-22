import type { DexClient, PoolSummary } from '@canton-dex/client';
import { listCip103Balances } from '@canton-dex/client/wallets';
import { Button, Card, Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useId, useRef } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { useTabFade } from '../../app/tabFade';
import { useWalletConnection } from '../../app/walletConnection';
import { DepositTicket } from './DepositTicket';
import {
  findPoolValue,
  formatPoolReserve,
  getPoolAccessStatus,
  getPositionRead,
  unavailableLabel,
  type PoolBalances,
} from './helpers';
import { PoolAccessBadge } from './PoolAccessBadge';
import { PoolSpotPrice } from './PoolSpotPrice';
import { PositionCard } from './PositionCard';
import { SummaryFigure } from './SummaryFigure';
import { SwapTicket } from './SwapTicket';
import { WithdrawTicket } from './WithdrawTicket';

export const operations = ['Swap', 'Deposit', 'Withdraw'] as const;

/**
 * One pool for the trader: its pair and access above its summary, the trader's position and the Swap, Deposit and
 * Withdraw tickets. After a failed read of the pools, the page shows no access and no figure from the pool state, and
 * takes no new request until a read succeeds.
 */
export function TraderPoolPage({
  client,
  pool,
  unavailable,
  operation,
  onOperationChange,
  onReloadPools,
  onBack,
}: {
  client: DexClient;
  pool: PoolSummary;
  /** True after a failed read of the pools: the access, the pause and the pool state are unknown. */
  unavailable: boolean;
  operation: string;
  onOperationChange: (operation: string) => void;
  /** Reads the pools again. */
  onReloadPools: () => void;
  onBack: () => void;
}) {
  const { panel, selectTab: selectOperation } = useTabFade(operation, onOperationChange);
  const { baseSymbol, quoteSymbol } = pool;
  const accessStatus = getPoolAccessStatus(pool, unavailable);
  const canRequest = accessStatus === 'approved';
  const spotPrice = unavailable ? null : pool.spotPrice;
  const reserves = unavailable ? null : pool.reserves;
  const value = findPoolValue(reserves);
  // The page is mounted only while its pool is open, so a reopened pool reads its position afresh.
  const positions = useAsync((signal) => client.positions.listPositions({ signal }), { pollWhile: () => true });
  const positionRead = getPositionRead(positions, pool, unavailable);
  const { cip103Wallet, snapSession } = useWalletConnection();
  const wallet = cip103Wallet ?? snapSession;
  const holdings = useAsync(
    async (signal) => {
      if (!cip103Wallet) return { wallet, balances: await client.faucet.listBalances({ signal }) };
      const party = await client.onboarding.loadOwnOnboarding({ signal });
      if (!party?.verifiedPartyId) throw new Error('Your account needs a verified party.');
      return { wallet, balances: await listCip103Balances(cip103Wallet, party.verifiedPartyId) };
    },
    { enabled: !!wallet && canRequest, reloadKey: wallet, pollWhile: () => true },
  );
  const balances: PoolBalances = !wallet
    ? 'disconnected'
    : !holdings.error && holdings.data?.wallet === wallet
      ? holdings.data.balances
      : 'unavailable';
  // A settled deposit or withdrawal also changes the reserves, which come from the pools.
  const onFinished = useCallback(() => {
    onReloadPools();
    positions.reload();
    holdings.reload();
  }, [onReloadPools, positions.reload, holdings.reload]);
  const heading = useRef<HTMLHeadingElement>(null);
  const statusId = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

  const reserveRows = [
    ['base', baseSymbol, reserves?.baseReserve],
    ['quote', quoteSymbol, reserves?.quoteReserve],
  ] as const;

  const panels = {
    Swap: (
      <SwapTicket
        client={client}
        pool={pool}
        balances={balances}
        onFinished={holdings.reload}
        canSwap={canRequest}
        statusId={statusId}
      />
    ),
    Deposit: (
      <DepositTicket
        pool={pool}
        spotPrice={spotPrice}
        canDeposit={canRequest}
        statusId={statusId}
        client={client}
        balances={balances}
        onFinished={onFinished}
      />
    ),
    Withdraw: (
      <WithdrawTicket
        client={client}
        pool={pool}
        positionRead={positionRead}
        canWithdraw={canRequest}
        statusId={statusId}
        balances={balances}
        onFinished={onFinished}
      />
    ),
  };

  return (
    <div className="trader-pool-page">
      <Button type="button" variant="link" className="pool-back-link" onClick={onBack}>
        <ArrowLeft aria-hidden="true" />
        All pools
      </Button>
      <header className="trader-pool-header">
        <h1 ref={heading} tabIndex={-1}>
          {pool.name}
        </h1>
        <PoolAccessBadge status={accessStatus} id={statusId} />
      </header>
      <div className="trader-pool-columns">
        <div className="trader-pool-summary">
          <Card role="group" aria-label="Pool summary" className="trader-pool-panel">
            <PoolSpotPrice spotPrice={spotPrice} baseSymbol={baseSymbol} quoteSymbol={quoteSymbol} />
            <dl className="trader-pool-rows trader-pool-rows-ruled">
              <div>
                <dt>TVL</dt>
                <dd>{value ? <SummaryFigure amount={value.totalValue} unit={quoteSymbol} /> : unavailableLabel}</dd>
              </div>
              {reserveRows.map(([side, symbol, reserve]) => (
                <div key={side}>
                  <dt>{symbol} reserve</dt>
                  <dd>{formatPoolReserve(reserve, symbol)}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <PositionCard
            pool={pool}
            spotPrice={spotPrice}
            reserves={reserves}
            positionRead={positionRead}
            balances={balances}
            canWithdraw={canRequest}
            onRetry={positions.reload}
          />
        </div>
        <Card className="liquidity-create-ticket trader-pool-panel">
          {wallet && canRequest && (
            <ErrorBanner error={holdings.error} title="Could not check balances" onRetry={holdings.reload} />
          )}
          <Tabs value={operation} onValueChange={selectOperation} className="gap-[18px]">
            <TabsList aria-label="Pool operations" className="pool-subtabs trader-pool-tabs">
              {operations.map((name) => (
                <TabsTrigger key={name} value={name} className="pool-subtab">
                  {name}
                </TabsTrigger>
              ))}
            </TabsList>
            <div ref={panel}>
              {operations.map((name) => (
                // Every panel stays mounted, so a hidden panel keeps its review, signature and pending request.
                <TabsContent
                  key={name}
                  value={name}
                  forceMount
                  hidden={operation !== name}
                  className="liquidity-operation"
                >
                  {panels[name]}
                </TabsContent>
              ))}
            </div>
          </Tabs>
        </Card>
      </div>
    </div>
  );
}
