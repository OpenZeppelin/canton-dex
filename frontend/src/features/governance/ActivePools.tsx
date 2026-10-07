import {
  Banner, Button, DataTable, Dialog, DialogContent, DialogDescription, DialogHeader,
  DialogTitle, DialogTrigger, LoadingButton, type DataTableColumn,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useDexClient, useSession } from '../../app/runtime';
import type { AsyncResult } from '../../app/useAsync';
import type {
  GovernanceDecision,
  GovernancePool,
  GovernanceStatus,
  OperatorDecision,
} from '../../lib/api/types';
import {
  formatDateTime,
  operatorDecisionLabels,
  operatorDecisionTones,
  shortParty,
} from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { SelectControl, TextControl } from '../../ui/Field';
import { Mono } from '../../ui/Mono';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';
import { namesOf, PendingBadge, useGovernanceAction, type Names } from './Governance';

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

/** A party by its name, or by its short identifier where the venue lists no name. */
function PartyName({ id, names }: { id: string; names: Names }) {
  return names.get(id) ?? <Mono>{shortParty(id)}</Mono>;
}

function Handover({ from, to, names }: { from: string; to: string; names: Names }) {
  return (
    <span className="text-xs">
      <PartyName id={from} names={names} /> to <PartyName id={to} names={names} />
    </span>
  );
}

function None() {
  return <span className="text-muted-foreground">None</span>;
}

function Decision({ decision, names }: { decision: GovernanceDecision; names: Names }) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge
        tone={operatorDecisionTones[decision.action]}
        label={operatorDecisionLabels[decision.action]}
      />
      <Handover from={decision.previousOperator} to={decision.successor} names={names} />
      <span className="text-muted-foreground text-xs">
        By <PartyName id={decision.actor} names={names} />,{' '}
        <time dateTime={decision.decidedAt}>{formatDateTime(decision.decidedAt)}</time>
      </span>
    </div>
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
    { id: 'pool', header: 'Pool', cell: (pool) => pool.name },
    {
      id: 'operator',
      header: 'Operator',
      cell: (pool) => (
        <div className="flex flex-col items-start gap-1">
          <PartyName id={pool.currentOperator} names={names} />
          {!pool.operatorReady ? <StatusBadge tone="warning" label="Not ready" /> : null}
        </div>
      ),
    },
    {
      id: 'proposal',
      header: 'Proposal',
      cell: (pool) =>
        pool.proposal ? (
          <div className="flex flex-col items-start gap-1">
            <PendingBadge />
            <Handover from={pool.proposal.previousOperator} to={pool.proposal.successor} names={names} />
          </div>
        ) : (
          <None />
        ),
    },
    {
      id: 'result',
      header: 'Confirmed result',
      cell: (pool) => (pool.lastDecision ? <Decision decision={pool.lastDecision} names={names} /> : <None />),
    },
    {
      id: 'delegation',
      header: 'Delegation',
      cell: (pool) =>
        pool.delegated ? (
          <StatusBadge tone="success" label="Granted" />
        ) : (
          <StatusBadge tone="warning" label="Not granted" />
        ),
    },
    {
      id: 'pause',
      header: 'Pool status',
      cell: (pool) => <PoolPauseStatus pause={{ paused: pool.paused, pausedAt: null }} />,
    },
    {
      id: 'release',
      header: 'Previous requests',
      // The venue says requests remain, not that their release has started.
      cell: (pool) =>
        pool.operatorChangePending ? (
          <StatusBadge label={pool.proposal ? 'Waiting for successor' : 'Pending release'} />
        ) : (
          <None />
        ),
    },
    {
      id: 'actions',
      header: 'Succession',
      cell: (pool) => (
        <PoolActions pool={pool} status={status} />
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

function PoolActions({ pool, status }: {
  pool: GovernancePool;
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

  if (pool.proposal) return (
    <div className="flex flex-col gap-2">
      <LoadingButton size="sm" variant="outline" loading={change.pending} disabled={change.pending}
        onClick={() => void change.act(() => client.governance.decide(pool.poolId, 'withdraw'))}>
        Withdraw proposal
      </LoadingButton>
      {change.error ? <Banner variant="error" size="compact" dismissible={false}>{change.error.message}</Banner> : null}
    </div>
  );

  return (
    <div className="flex flex-col gap-2">
      <Dialog open={open} onOpenChange={(next) => {
        if (change.pending) return;
        if (next) change.clearError();
        setOpen(next);
      }}>
        <DialogTrigger asChild>
          <Button size="sm" className="whitespace-nowrap px-4" disabled={change.pending}>
            Propose successor
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Propose successor</DialogTitle>
            <DialogDescription>{pool.name}</DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-4" onSubmit={(event) => {
            event.preventDefault();
            void propose();
          }}>
            {change.error ? <Banner variant="error" size="compact" dismissible={false}>{change.error.message}</Banner> : null}
            <TextControl label="Successor party" placeholder="Party ID" value={chosen}
              onChange={(event) => setChosen(event.target.value)} disabled={change.pending} />
            <LoadingButton type="submit" loading={change.pending} disabled={change.pending || reason !== undefined}
              aria-describedby={reason ? reasonId : undefined}>
              Propose successor
            </LoadingButton>
            {reason ? <p id={reasonId} className="text-muted-foreground text-xs">{reason}</p> : null}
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
    <div className="flex flex-col gap-6 fade-in">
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
