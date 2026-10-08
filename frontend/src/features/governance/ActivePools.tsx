import {
  Banner,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  LoadingButton,
  type DataTableColumn,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useDexClient, useSession } from '../../app/runtime';
import type { AsyncResult } from '../../app/useAsync';
import type { GovernanceDecision, GovernancePool, GovernanceStatus, OperatorDecision } from '../../lib/api/types';
import { formatDateTime, operatorDecisionLabels, operatorDecisionTones } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { DetailDialog } from '../../ui/DetailDialog';
import { SelectControl, TextControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { namesOf, Party, PartyName, PendingBadge, useGovernanceAction, type Names } from './Governance';

/** Where a pool stands now. An open proposal comes first, and the result before it is history. */
type SuccessionState = 'pending' | OperatorDecision | 'none';

function stateOf(pool: GovernancePool): SuccessionState {
  if (pool.proposal) return 'pending';
  return pool.lastDecision?.action ?? 'none';
}

/** The select's value for "no filter": a kit listbox item cannot carry an empty value. */
const ALL = 'all';

type Filter = SuccessionState | typeof ALL;

const FILTERS: { value: Filter; label: string }[] = [
  { value: ALL, label: 'All' },
  { value: 'pending', label: 'Pending' },
  { value: 'accept', label: operatorDecisionLabels.accept },
  { value: 'reject', label: operatorDecisionLabels.reject },
  { value: 'withdraw', label: operatorDecisionLabels.withdraw },
  { value: 'none', label: 'No succession' },
];

function Handover({ from, to, names }: { from: string; to: string; names: Names }) {
  return (
    <span className="text-xs">
      <PartyName id={from} names={names} /> to <PartyName id={to} names={names} />
    </span>
  );
}

function Decision({ decision, names }: { decision: GovernanceDecision; names: Names }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge tone={operatorDecisionTones[decision.action]} label={operatorDecisionLabels[decision.action]} />
      <Handover from={decision.previousOperator} to={decision.successor} names={names} />
      <span className="text-muted-foreground text-xs">
        By <PartyName id={decision.actor} names={names} />,{' '}
        <time dateTime={decision.decidedAt}>{formatDateTime(decision.decidedAt)}</time>
      </span>
    </div>
  );
}

function HandoverStatus({ pool, names }: { pool: GovernancePool; names: Names }) {
  return (
    <div className="flex flex-col items-start gap-1.5">
      {pool.proposal ? (
        <>
          <PendingBadge />
          <span className="text-muted-foreground text-xs">
            To <PartyName id={pool.proposal.successor} names={names} />
          </span>
        </>
      ) : null}
      {pool.lastDecision ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {pool.proposal ? <span className="text-muted-foreground text-xs">Previous</span> : null}
          <StatusBadge
            tone={operatorDecisionTones[pool.lastDecision.action]}
            label={operatorDecisionLabels[pool.lastDecision.action]}
          />
        </div>
      ) : !pool.proposal ? (
        <span className="text-muted-foreground text-xs">No succession</span>
      ) : null}
      {pool.operatorChangePending ? (
        <StatusBadge label={pool.proposal ? 'Waiting for successor' : 'Pending release'} />
      ) : null}
    </div>
  );
}

function PoolDetails({ pool, names }: { pool: GovernancePool; names: Names }) {
  return (
    <DetailDialog title={pool.name} label={`Details for ${pool.name}`}>
      <DataList
        items={[
          { label: 'Current operator', value: <Party id={pool.currentOperator} names={names} /> },
          {
            label: 'Operator service',
            value: (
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
          {
            label: 'Previous requests',
            value: pool.operatorChangePending ? (
              <StatusBadge label={pool.proposal ? 'Waiting for successor' : 'Pending release'} />
            ) : (
              'No pending release'
            ),
          },
        ]}
      />
      {pool.proposal ? (
        <section className="bg-surface flex flex-col gap-4 rounded-xl p-4">
          <h3 className="text-sm font-semibold">Open proposal</h3>
          <DataList
            items={[
              { label: 'Previous operator', value: <Party id={pool.proposal.previousOperator} names={names} /> },
              { label: 'Successor', value: <Party id={pool.proposal.successor} names={names} /> },
            ]}
          />
          <CopyField label="Proposal ID" value={pool.proposal.proposalId} />
        </section>
      ) : null}
      {pool.lastDecision ? (
        <section className="bg-surface flex flex-col gap-4 rounded-xl p-4">
          <h3 className="text-sm font-semibold">Last confirmed decision</h3>
          <Decision decision={pool.lastDecision} names={names} />
          <CopyField label="Proposal ID" value={pool.lastDecision.proposalId} />
        </section>
      ) : null}
      <CopyField label="Pool ID" value={pool.poolId} />
    </DetailDialog>
  );
}

function SuccessionTable({
  venue,
  status,
  titleId,
  filter,
  onShowAll,
}: {
  venue: GovernanceStatus;
  status: AsyncResult<GovernanceStatus>;
  titleId: string;
  filter: Filter;
  onShowAll: () => void;
}) {
  if (venue.pools.length === 0) return <EmptyState title="No pools yet" />;
  const rows = filter === ALL ? venue.pools : venue.pools.filter((pool) => stateOf(pool) === filter);
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No pool matches"
        action={
          <Button size="sm" variant="secondary" onClick={onShowAll}>
            Show all pools
          </Button>
        }
      />
    );
  }

  const names = namesOf(venue);
  const columns: DataTableColumn<GovernancePool>[] = [
    { id: 'pool', header: 'Pool', cell: (pool) => <span className="font-semibold">{pool.name}</span> },
    {
      id: 'operator',
      header: 'Operator',
      cell: (pool) => (
        <div className="flex flex-col items-start gap-1">
          <PartyName id={pool.currentOperator} names={names} />
          <StatusBadge
            tone={pool.operatorReady ? 'success' : 'warning'}
            label={pool.operatorReady ? 'Ready' : 'Not ready'}
          />
        </div>
      ),
    },
    {
      id: 'trading',
      header: 'Trading',
      cell: (pool) => (
        <div className="flex flex-col items-start gap-1.5">
          {pool.paused || (pool.delegated && pool.operatorReady) ? (
            <PoolPauseStatus pause={{ paused: pool.paused, pausedAt: null }} />
          ) : (
            <StatusBadge tone="warning" label="Blocked" />
          )}
          {!pool.delegated ? <StatusBadge tone="warning" label="No delegation" /> : null}
        </div>
      ),
    },
    {
      id: 'handover',
      header: 'Handover',
      cell: (pool) => <HandoverStatus pool={pool} names={names} />,
    },
    {
      id: 'actions',
      header: 'Actions',
      cell: (pool) => (
        <div className="flex flex-wrap items-center gap-1.5">
          <PoolActions pool={pool} names={names} status={status} />
          <PoolDetails pool={pool} names={names} />
        </div>
      ),
    },
  ];

  return (
    <DataTable
      aria-labelledby={titleId}
      columns={columns}
      rows={rows}
      getRowKey={(pool) => pool.poolId}
      className="border-0"
    />
  );
}

function PoolActions({
  pool,
  names,
  status,
}: {
  pool: GovernancePool;
  names: Names;
  status: AsyncResult<GovernanceStatus>;
}) {
  const client = useDexClient();
  const change = useGovernanceAction(status);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState('');
  const reasonId = useId();
  const successor = chosen.trim();
  const reason = successor === '' ? 'Enter the successor party ID.' : undefined;

  async function propose() {
    if (change.pending || reason) return;
    if (await change.act(() => client.governance.propose(pool.poolId, successor))) {
      setOpen(false);
      setChosen('');
    }
  }

  if (pool.proposal)
    return (
      <div className="flex flex-col gap-2">
        <LoadingButton
          size="sm"
          variant="outline"
          loading={change.pending}
          disabled={change.pending}
          onClick={() => void change.act(() => client.governance.decide(pool.poolId, 'withdraw'))}
        >
          Withdraw proposal
        </LoadingButton>
        {change.error ? (
          <Banner variant="error" size="compact" dismissible={false}>
            {change.error.message}
          </Banner>
        ) : null}
      </div>
    );

  return (
    <div className="flex flex-col gap-2">
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (change.pending) return;
          if (next) change.clearError();
          setOpen(next);
        }}
      >
        <DialogTrigger asChild>
          <Button size="sm" variant="outline" className="whitespace-nowrap px-4" disabled={change.pending}>
            Propose successor
          </Button>
        </DialogTrigger>
        <DialogContent className="dx-flow-dialog">
          <DialogHeader>
            <DialogTitle>Propose successor</DialogTitle>
            <DialogDescription>{pool.name}</DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void propose();
            }}
          >
            {change.error ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {change.error.message}
              </Banner>
            ) : null}
            <div className="bg-surface rounded-xl p-4">
              <DataList
                items={[
                  { label: 'Current operator', value: <PartyName id={pool.currentOperator} names={names} /> },
                  { label: 'Scope', value: 'This pool' },
                ]}
              />
              <p className="text-muted-foreground mt-3 text-xs">
                Proposing pauses this pool and revokes its current delegation.
              </p>
            </div>
            <TextControl
              label="Successor party"
              placeholder="Party ID"
              value={chosen}
              hint="The successor needs a configured operator service to activate."
              onChange={(event) => setChosen(event.target.value)}
              disabled={change.pending}
            />
            <LoadingButton
              type="submit"
              loading={change.pending}
              disabled={change.pending || reason !== undefined}
              aria-describedby={reason ? reasonId : undefined}
            >
              Propose successor
            </LoadingButton>
            {reason ? (
              <p id={reasonId} className="text-muted-foreground text-xs">
                {reason}
              </p>
            ) : null}
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Each active pool's operator, succession state and DVV controls. */
export function ActivePools({ status }: { status: AsyncResult<GovernanceStatus> }) {
  const me = useSession().current;
  const titleId = useId();
  const [filter, setFilter] = useState<Filter>(ALL);
  if (me?.role !== 'DVV') return null;

  return (
    <div className="flex flex-col gap-7 fade-in">
      <PageHeader title="Active pools" />
      <Card>
        <CardHeader
          title="Pools"
          titleId={titleId}
          actions={
            <div className="w-44">
              <SelectControl
                label="Succession status"
                hideLabel
                value={filter}
                onValueChange={(value) => setFilter(value as Filter)}
                options={FILTERS}
              />
            </div>
          }
        />
        <AsyncSection result={status} label="Loading pools" rows={3}>
          {(venue) => (
            <SuccessionTable
              venue={venue}
              status={status}
              titleId={titleId}
              filter={filter}
              onShowAll={() => setFilter(ALL)}
            />
          )}
        </AsyncSection>
      </Card>
    </div>
  );
}
