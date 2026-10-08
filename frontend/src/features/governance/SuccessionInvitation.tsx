import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useId } from 'react';
import { useDexClient, useSession } from '../../app/runtime';
import type { AsyncResult } from '../../app/useAsync';
import type { GovernancePool, GovernanceStatus } from '../../lib/api/types';
import { formatDateTime, operatorDecisionLabels, operatorDecisionTones } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { Disclosure } from '../../ui/Disclosure';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { namesOf, Party, PartyName, PendingBadge, useGovernanceAction, type Names } from './Governance';
import { successorPools } from './succession';

/** A successor's invitation and confirmed result, opened from its notification. */
export function SuccessionInvitation({ status }: { status: AsyncResult<GovernanceStatus> }) {
  const me = useSession().current;
  const change = useGovernanceAction(status);
  if (me?.role !== 'OPERATOR' || !me.partyId) return null;

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-7 fade-in">
      <PageHeader title="Succession invitation" />
      {change.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {change.error.message}
        </Banner>
      ) : null}
      <AsyncSection result={status} label="Loading succession invitation" rows={2}>
        {(venue) => <Invitation venue={venue} partyId={me.partyId!} pending={change.pending} act={change.act} />}
      </AsyncSection>
    </div>
  );
}

function Invitation({
  venue,
  partyId,
  pending,
  act,
}: {
  venue: GovernanceStatus;
  partyId: string;
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const pools = successorPools(venue, partyId);
  if (pools.length === 0) return <EmptyState title="No succession invitation" />;

  const names = namesOf(venue);
  return (
    <>
      {pools.map((pool) => (
        <InvitedPool key={pool.poolId} pool={pool} names={names} pending={pending} act={act} />
      ))}
    </>
  );
}

function InvitedPool({
  pool,
  names,
  pending,
  act,
}: {
  pool: GovernancePool;
  names: Names;
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const client = useDexClient();
  const titleId = useId();
  const succession = pool.proposal ?? pool.lastDecision!;
  const decision = pool.lastDecision;
  const activating =
    !pool.proposal &&
    decision?.action === 'accept' &&
    pool.currentOperator === decision.successor &&
    !pool.operatorReady;

  return (
    <Card role="region" aria-labelledby={titleId}>
      <CardHeader
        title={pool.name}
        titleId={titleId}
        actions={
          pool.proposal ? (
            <PendingBadge />
          ) : (
            <StatusBadge
              tone={operatorDecisionTones[decision!.action]}
              label={decision!.action === 'reject' ? 'Declined' : operatorDecisionLabels[decision!.action]}
            />
          )
        }
      />
      <CardContent className="flex flex-col gap-6 p-6 sm:p-7">
        <div className="bg-surface flex flex-wrap items-center gap-4 rounded-xl p-5">
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground mb-1 text-xs">Previous operator</p>
            <div className="text-sm font-semibold">
              <PartyName id={succession.previousOperator} names={names} />
            </div>
          </div>
          <span aria-hidden="true" className="text-muted-foreground text-xl">
            →
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground mb-1 text-xs">Successor</p>
            <div className="text-sm font-semibold">
              <PartyName id={succession.successor} names={names} />
            </div>
          </div>
        </div>
        <DataList
          items={[
            { label: 'Current operator', value: <PartyName id={pool.currentOperator} names={names} /> },
            ...(decision && !pool.proposal
              ? [
                  {
                    label: 'Confirmed',
                    value: <time dateTime={decision.decidedAt}>{formatDateTime(decision.decidedAt)}</time>,
                  },
                ]
              : []),
            {
              label: activating ? 'Activation' : 'Operator service',
              value: activating ? (
                <PendingBadge />
              ) : (
                <StatusBadge
                  tone={pool.operatorReady ? 'success' : 'warning'}
                  label={pool.operatorReady ? 'Ready' : 'Not ready'}
                />
              ),
            },
            {
              label: 'Delegation',
              value: (
                <StatusBadge
                  tone={pool.delegated ? 'success' : 'warning'}
                  label={pool.delegated ? 'Granted' : 'Not granted'}
                />
              ),
            },
            { label: 'Pool status', value: <PoolPauseStatus pause={{ paused: pool.paused, pausedAt: null }} /> },
            ...(pool.operatorChangePending
              ? [
                  {
                    label: 'Previous requests',
                    value: <StatusBadge label={pool.proposal ? 'Waiting for successor' : 'Pending release'} />,
                  },
                ]
              : []),
          ]}
        />
        {pool.proposal ? (
          <div className="flex flex-col gap-4 border-t pt-5">
            <p className="text-muted-foreground text-xs">
              Accept to take over this pool. Activation and release of previous requests are tracked separately.
            </p>
            <div className="flex flex-wrap gap-2.5">
              <Button
                className="flex-1"
                loading={pending}
                disabled={pending}
                onClick={() => void act(() => client.governance.decide(pool.poolId, 'accept'))}
              >
                Accept
              </Button>
              <Button
                className="flex-1"
                variant="outline"
                disabled={pending}
                onClick={() => void act(() => client.governance.decide(pool.poolId, 'reject'))}
              >
                Decline
              </Button>
            </div>
          </div>
        ) : null}
        <Disclosure summary="Party and proposal details">
          <DataList
            items={[
              { label: 'Previous operator', value: <Party id={succession.previousOperator} names={names} /> },
              { label: 'Successor', value: <Party id={succession.successor} names={names} /> },
              ...(decision && !pool.proposal
                ? [{ label: 'Decided by', value: <Party id={decision.actor} names={names} /> }]
                : []),
            ]}
          />
          <CopyField label="Proposal ID" value={succession.proposalId} />
          <CopyField label="Pool ID" value={pool.poolId} />
        </Disclosure>
      </CardContent>
    </Card>
  );
}
