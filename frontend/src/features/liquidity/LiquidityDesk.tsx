import { Banner, Button } from '@openzeppelin/ui-components';
import { useState } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { useAsync, useChange } from '../../app/useAsync';
import { useRequestLocation } from '../../app/useRequestLocation';
import { Card } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { accessiblePoolIds, grantedPoolIds, usePoolAccess } from '../pools/usePoolAccess';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { eligiblePools } from '../swap/terms';
import { Balances } from '../tokens/Balances';
import { useWalletSigner } from '../wallet/signing';
import { SigningKey } from '../wallet/SigningKey';
import { DepositTicket } from './DepositTicket';
import { LiquidityHistory } from './LiquidityHistory';
import { Positions } from './Positions';
import { lifecycle } from './terms';
import { useRequestHistory } from './useRequestHistory';
import { WithdrawTicket } from './WithdrawTicket';

/** Deposits, redemption and recovery need current pool access; positions and history do not. */
export function LiquidityDesk({
  onGoToOnboarding,
  initialPoolId,
  restoreRequests = false,
  onPoolId,
  onRequestsChange,
}: {
  onGoToOnboarding: () => void;
  initialPoolId?: string;
  restoreRequests?: boolean;
  onPoolId?: (poolId: string) => void;
  onRequestsChange?: (requests: boolean) => void;
}) {
  const client = useDexClient();
  const wallet = useWallet();
  const [poolId, setPoolId] = useState(initialPoolId ?? '');
  const [redeemingPoolId, setRedeemingPoolId] = useState<string>();

  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const catalogue = usePoolCatalogue();
  const access = usePoolAccess();
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client]);
  const positions = useAsync((signal) => client.lp.positions({ signal }), [client]);
  const deposits = useRequestHistory(
    (query, signal) => client.lp.deposits(query, { signal }),
    [client],
  );
  const withdrawals = useRequestHistory(
    (query, signal) => client.lp.withdrawals(query, { signal }),
    [client],
  );

  const party = onboarding.data?.party ?? null;
  const signer = useWalletSigner(wallet, party);
  const openPoolIds = accessiblePoolIds(access);
  const displayedPoolIds = grantedPoolIds(access.data);
  const open = eligiblePools(catalogue.data ?? [], displayedPoolIds);
  const selected = open.find((pool) => pool.poolId === poolId) ?? open[0];
  const pool = useAsync(
    (signal) => client.pools.get(selected!.poolId, { signal }),
    [client, selected?.poolId],
    { enabled: selected !== undefined },
  );
  const history = useRequestLocation(
    restoreRequests,
    [onboarding, catalogue, access, balances, positions, deposits.activity, withdrawals.activity, ...(selected ? [pool] : [])],
    onRequestsChange,
  );

  function refreshHoldings() {
    balances.reload();
    positions.reload();
    if (selected) pool.reload();
  }

  // A status change in either history can move holdings, LP and the pool's
  // reserves, whether or not the other history could be read.
  useChange(lifecycle(deposits.activity.data), refreshHoldings);
  useChange(lifecycle(withdrawals.activity.data), refreshHoldings);
  const held = balances.data?.balances ?? [];
  // From the latest read, so a draft checks against what is redeemable now.
  const redeeming = positions.data?.items.find(
    (position) => position.poolId === redeemingPoolId && displayedPoolIds.includes(position.poolId),
  );
  // A withdrawal acts on its position's pool, whichever pool the deposit ticket shows.
  const redeemingPause = catalogue.data?.find((entry) => entry.poolId === redeeming?.poolId);

  if (onboarding.loading && onboarding.data === undefined) {
    return <Loading label="Loading your account" />;
  }
  if (onboarding.error && onboarding.data === undefined) {
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;
  }

  return (
    <div className="flex flex-col gap-6 fade-in max-w-5xl">
      <PageHeader title="Liquidity" />

      {wallet === null ? (
        <Banner variant="warning" size="compact" dismissible={false}>
          No wallet configured
        </Banner>
      ) : null}

      {catalogue.error && catalogue.data !== undefined ? (
        <RefreshFailure error={catalogue.error} onRetry={catalogue.reload} />
      ) : null}

      {access.error && access.data !== undefined ? (
        <RefreshFailure error={access.error} onRetry={access.reload} />
      ) : null}

      {/* The ticket leads; the balances it spends from sit beside it on a wide screen. */}
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        {selected ? (
          <DepositTicket
            key={selected.poolId}
            pools={open}
            accessUnavailable={access.error !== undefined}
            pool={pool}
            pause={selected}
            poolId={selected.poolId}
            onPoolId={(next) => {
              setPoolId(next);
              onPoolId?.(next);
            }}
            balances={balances}
            signer={signer}
            unresolvedRequestId={deposits.recovering}
            onDispatched={deposits.dispatched}
            onSettled={refreshHoldings}
            onSubmitted={() => {
              deposits.activity.reload();
              refreshHoldings();
            }}
          />
        ) : (
          <Card>
            {access.error ? (
              <ErrorState error={access.error} onRetry={access.reload} />
            ) : access.data === undefined ? (
              <Loading label="Loading pool access" />
            ) : (
              <EmptyState
                title="No pools are open to you"
                description={onboarding.data?.status === 'COMPLETED' ? 'Request pool access from your Dashboard.' : undefined}
                action={onboarding.data?.status !== 'COMPLETED' && (
                  <Button variant="secondary" size="sm" onClick={onGoToOnboarding}>
                    Go to onboarding
                  </Button>
                )}
              />
            )}
          </Card>
        )}
        <Balances balances={balances} />
      </div>

      <Positions
        positions={positions}
        balances={held}
        openPoolIds={openPoolIds}
        catalogue={catalogue.data ?? []}
        disabled={redeeming !== undefined}
        onWithdraw={(position) => setRedeemingPoolId(position.poolId)}
      />

      {redeeming ? (
        <WithdrawTicket
          key={redeeming.poolId}
          position={redeeming}
          accessUnavailable={access.error !== undefined}
          pause={redeemingPause}
          balances={held}
          signer={signer}
          unresolvedRequestId={withdrawals.recovering}
          onDispatched={withdrawals.dispatched}
          onSubmitted={() => {
            withdrawals.activity.reload();
            refreshHoldings();
          }}
          onClose={() => setRedeemingPoolId(undefined)}
        />
      ) : null}

      <div ref={history} className="flex flex-col gap-6 scroll-mt-20" onFocusCapture={() => onRequestsChange?.(true)}>
        <LiquidityHistory
          title="Your deposits"
          history={deposits}
          balances={held}
          signer={signer}
          openPoolIds={openPoolIds}
          prepareRecovery={(requestId) => client.lp.prepareDepositCancellation(requestId)}
          submitRecovery={(requestId, input) => client.lp.submitDepositCancellation(requestId, input)}
          onRecovered={() => {
            deposits.activity.reload();
            refreshHoldings();
          }}
        />

        <LiquidityHistory
          title="Your withdrawals"
          history={withdrawals}
          balances={held}
          signer={signer}
          openPoolIds={openPoolIds}
          prepareRecovery={(requestId) => client.lp.prepareWithdrawalCancellation(requestId)}
          submitRecovery={(requestId, input) =>
            client.lp.submitWithdrawalCancellation(requestId, input)
          }
          onRecovered={() => {
            withdrawals.activity.reload();
            refreshHoldings();
          }}
        />
      </div>

      {wallet ? <SigningKey wallet={wallet} party={party} /> : null}
    </div>
  );
}
