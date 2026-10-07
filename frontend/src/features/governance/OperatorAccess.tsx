import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useNotificationPublish } from '../../app/notifications';
import { useDexClient, useSession } from '../../app/runtime';
import type { AsyncResult } from '../../app/useAsync';
import type { GovernanceStatus } from '../../lib/api/types';
import { Card } from '../../ui/Card';
import { SelectControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection } from '../../ui/States';
import { useGovernanceAction } from './Governance';

export function OperatorAccess({ status }: { status: AsyncResult<GovernanceStatus> }) {
  const me = useSession().current;
  const change = useGovernanceAction(status);
  if (me?.role !== 'OPERATOR') return null;

  return (
    <div className="flex flex-col gap-6 fade-in">
      <PageHeader title="Approve access" />
      {change.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {change.error.message}
        </Banner>
      ) : null}
      <AsyncSection result={status} label="Loading pool access" rows={2}>
        {(venue) => <AccessApproval venue={{ ...venue, pools: venue.pools.filter((pool) =>
          pool.currentOperator === me.partyId && pool.operatorReady,
        ) }} pending={change.pending} act={change.act} />}
      </AsyncSection>
    </div>
  );
}

function AccessApproval({
  venue,
  pending,
  act,
}: {
  venue: GovernanceStatus;
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const client = useDexClient();
  const [trader, setTrader] = useState('');
  const [poolId, setPoolId] = useState('');
  const publish = useNotificationPublish();
  const reasonId = useId();
  const reason = venue.traders.length === 0
    ? 'No registered traders available.'
    : venue.pools.length === 0
      ? 'No pools available.'
      : !venue.traders.some((party) => party.partyId === trader) || !venue.pools.some((pool) => pool.poolId === poolId)
        ? 'Choose a trader and a pool.'
        : undefined;

  async function approve() {
    if (pending || reason) return;
    const traderName = venue.traders.find((party) => party.partyId === trader)?.displayName ?? 'Trader';
    const poolName = venue.pools.find((pool) => pool.poolId === poolId)?.name ?? 'the selected pool';
    if (await act(() => client.governance.approveAccess(poolId, trader))) {
      publish([{
        id: `access:${poolId}:${trader}:${crypto.randomUUID()}`,
        title: 'Pool access approved',
        detail: `${traderName} can now use ${poolName}.`,
        tone: 'success',
        destination: 'operator-access',
      }]);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-col gap-4 p-5">
        <div className="flex flex-wrap items-end gap-2.5">
          <div className="min-w-52 flex-1">
            <SelectControl
              label="Trader"
              placeholder="Choose a trader"
              options={venue.traders.map((party) => ({ value: party.partyId, label: party.displayName }))}
              value={trader}
              onValueChange={setTrader}
              disabled={pending}
            />
          </div>
          <div className="min-w-52 flex-1">
            <SelectControl
              label="Pool"
              placeholder="Choose a pool"
              options={venue.pools.map((pool) => ({ value: pool.poolId, label: pool.name }))}
              value={poolId}
              onValueChange={setPoolId}
              disabled={pending}
            />
          </div>
          <Button
            loading={pending}
            disabled={pending || reason !== undefined}
            aria-describedby={reason ? reasonId : undefined}
            onClick={() => void approve()}
          >
            Approve access
          </Button>
        </div>
        {reason ? <p id={reasonId} className="text-muted-foreground text-xs">{reason}</p> : null}
      </CardContent>
    </Card>
  );
}
