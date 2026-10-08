import {
  Banner,
  Button,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  LoadingButton,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useNotificationPublish } from '../../app/notifications';
import { useDemoApi, useDexClient, useSession } from '../../app/runtime';
import type { AsyncResult } from '../../app/useAsync';
import type { GovernanceStatus } from '../../lib/api/types';
import { Card } from '../../ui/Card';
import { SelectControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection } from '../../ui/States';
import { PoolAccessRequests } from '../onboarding/PoolAccessRequests';
import { useGovernanceAction } from './Governance';

export function OperatorAccess({ status }: { status: AsyncResult<GovernanceStatus> }) {
  const me = useSession().current;
  const demo = useDemoApi();
  const change = useGovernanceAction(status);
  if (me?.role !== 'OPERATOR') return null;

  return (
    <div className="flex flex-col gap-7 fade-in">
      <PageHeader title="Pool access" />
      <PoolAccessRequests />
      {demo === null ? (
        <AsyncSection result={status} label="Loading pool access" rows={2}>
          {(venue) => (
            <AccessApproval
              venue={{
                ...venue,
                pools: venue.pools.filter((pool) => pool.currentOperator === me.partyId && pool.operatorReady),
              }}
              pending={change.pending}
              error={change.error}
              act={change.act}
              clearError={change.clearError}
            />
          )}
        </AsyncSection>
      ) : null}
    </div>
  );
}

function AccessApproval({
  venue,
  pending,
  error,
  act,
  clearError,
}: {
  venue: GovernanceStatus;
  pending: boolean;
  error: Error | undefined;
  act: (work: () => Promise<void>) => Promise<boolean>;
  clearError: () => void;
}) {
  const client = useDexClient();
  const [trader, setTrader] = useState('');
  const [poolId, setPoolId] = useState('');
  const [open, setOpen] = useState(false);
  const publish = useNotificationPublish();
  const reasonId = useId();
  const reason =
    venue.traders.length === 0
      ? 'No registered traders available.'
      : venue.pools.length === 0
        ? 'No pools available.'
        : !venue.traders.some((party) => party.partyId === trader) ||
            !venue.pools.some((pool) => pool.poolId === poolId)
          ? 'Choose a trader and a pool.'
          : undefined;

  async function approve() {
    if (pending || reason) return;
    const traderName = venue.traders.find((party) => party.partyId === trader)?.displayName ?? 'Trader';
    const poolName = venue.pools.find((pool) => pool.poolId === poolId)?.name ?? 'the selected pool';
    if (await act(() => client.governance.approveAccess(poolId, trader))) {
      setOpen(false);
      setTrader('');
      setPoolId('');
      publish([
        {
          id: `access:${poolId}:${trader}:${crypto.randomUUID()}`,
          title: 'Pool access approved',
          detail: `${traderName} can now use ${poolName}.`,
          tone: 'success',
          destination: 'operator-access',
        },
      ]);
    }
  }

  return (
    <Card>
      <CardContent className="flex flex-wrap items-center justify-between gap-5 p-6">
        <div>
          <h2 className="text-sm font-semibold">Manual approval</h2>
          <p className="text-muted-foreground mt-1 text-xs">Grant a registered trader access to one of your pools.</p>
        </div>
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (pending) return;
            if (next) clearError();
            setOpen(next);
          }}
        >
          <DialogTrigger asChild>
            <Button variant="outline">Approve access</Button>
          </DialogTrigger>
          <DialogContent className="dx-flow-dialog">
            <DialogHeader>
              <DialogTitle>Approve access</DialogTitle>
              <DialogDescription>Choose a trader and a pool you operate.</DialogDescription>
            </DialogHeader>
            <form
              className="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault();
                void approve();
              }}
            >
              {error ? (
                <Banner variant="error" size="compact" dismissible={false}>
                  {error.message}
                </Banner>
              ) : null}
              <SelectControl
                label="Trader"
                placeholder="Choose a trader"
                options={venue.traders.map((party) => ({ value: party.partyId, label: party.displayName }))}
                value={trader}
                onValueChange={setTrader}
                disabled={pending}
              />
              <SelectControl
                label="Pool"
                placeholder="Choose a pool"
                options={venue.pools.map((pool) => ({ value: pool.poolId, label: pool.name }))}
                value={poolId}
                onValueChange={setPoolId}
                disabled={pending}
              />
              <LoadingButton
                type="submit"
                loading={pending}
                disabled={pending || reason !== undefined}
                aria-describedby={reason ? reasonId : undefined}
              >
                Approve access
              </LoadingButton>
              {reason ? (
                <p id={reasonId} className="text-muted-foreground text-xs">
                  {reason}
                </p>
              ) : null}
            </form>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
