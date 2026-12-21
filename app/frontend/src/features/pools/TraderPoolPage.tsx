import type { DexClient, PoolSummary } from '@canton-dex/client';
import { listCip103Balances } from '@canton-dex/client/wallets';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@openzeppelin/ui-components';
import { useCallback, useEffect, useId, useRef } from 'react';
import { ErrorBanner, useAsync } from '../../app/async';
import { useTabFade } from '../../app/tabFade';
import { useWalletConnection } from '../../app/walletConnection';
import { DepositTicket } from './DepositTicket';
import { getPositionRead, type PoolBalances } from './helpers';
import { PositionCard } from './PositionCard';
import { SwapTicket } from './SwapTicket';
import { TokenPair } from './TokenPair';
import { WithdrawTicket } from './WithdrawTicket';

export const operations = ['Swap', 'Deposit', 'Withdraw'] as const;

export function TraderPoolPage({
  client,
  pool,
  spotPrice,
  canRequest,
  statusLabel,
  operation,
  onOperationChange,
  onBack,
}: {
  client: DexClient;
  pool: PoolSummary;
  spotPrice: string | null;
  canRequest: boolean;
  statusLabel: string;
  operation: string;
  onOperationChange: (operation: string) => void;
  onBack: () => void;
}) {
  const { panel, selectTab: selectOperation } = useTabFade(operation, onOperationChange);
  // The page is mounted only while its pool is open, so a reopened pool reads its position afresh.
  const positions = useAsync((signal) => client.positions.listPositions({ signal }), { pollWhile: () => true });
  const positionRead = getPositionRead(positions, pool.poolId);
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
  const onFinished = useCallback(() => {
    positions.reload();
    holdings.reload();
  }, [positions.reload, holdings.reload]);
  const heading = useRef<HTMLHeadingElement>(null);
  const statusId = useId();
  const poolNameId = useId();

  useEffect(() => {
    heading.current?.focus();
  }, []);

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
                  <span id={statusId} className="pool-caption">
                    {statusLabel}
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
        <Card className="liquidity-create-ticket">
          {wallet && canRequest && (
            <ErrorBanner error={holdings.error} title="Could not check balances" onRetry={holdings.reload} />
          )}
          <Tabs value={operation} onValueChange={selectOperation} className="gap-[18px]">
            <TabsList aria-label="Pool operations">
              {operations.map((name) => (
                <TabsTrigger key={name} value={name}>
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
    </section>
  );
}
