import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useState } from 'react';
import { useDexClient, useSession, useSignedInClient } from '../../app/runtime';
import { useAction, useAsync, type AsyncResult } from '../../app/useAsync';
import type { GovernancePool, GovernanceStatus, Profile } from '../../lib/api/types';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { SelectControl } from '../../ui/Field';
import { Mono } from '../../ui/Mono';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PoolPauseStatus } from '../pools/PoolStatus';

type Names = ReadonlyMap<string, string>;

/** A party by the name the venue gives it, with the identifier a reader can compare. */
function Party({ id, names }: { id: string; names: Names }) {
  const name = names.get(id);
  if (!name) return <Mono>{id}</Mono>;
  return (
    <span className="flex flex-col wrap-anywhere">
      {name}
      <Mono>{id}</Mono>
    </span>
  );
}

/**
 * The venue's operator change, read again for as long as the DVV or an operator
 * of the real venue is signed in, because it decides which sections they have.
 */
export function useGovernance(
  enabled: boolean,
  accountId: string | undefined,
): AsyncResult<GovernanceStatus> {
  const client = useSignedInClient();
  return useAsync((signal) => client!.governance.status({ signal }), [client, accountId], {
    pollWhile: () => true,
    enabled: enabled && client !== null,
  });
}

/**
 * The venue-wide operator change, on one screen for the DVV and the operators.
 *
 * Each control shows only to the party the venue lets use it. The venue checks
 * every change again, so a hidden control is no permission.
 */
export function Governance({ status }: { status: AsyncResult<GovernanceStatus> }) {
  const me = useSession().current;
  // One change at a time. It resolves true once the venue accepted it.
  const change = useAction(async (work: () => Promise<void>) => {
    await work();
    return true;
  });

  async function act(work: () => Promise<void>): Promise<boolean> {
    const done = await change.perform(work);
    status.reload();
    return done === true;
  }

  return (
    <div className="flex flex-col gap-6 fade-in">
      <PageHeader
        title={me?.role === 'DVV' ? 'Governance' : 'Operator changes'}
        description="One operator runs every pool. A change pauses them all, and a pool resumes only after the previous operator’s requests are released."
      />
      {change.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {change.error.message}
        </Banner>
      ) : null}
      <AsyncSection result={status} label="Loading the venue operator" rows={2}>
        {(venue) => <Venue venue={venue} me={me} pending={change.pending} act={act} />}
      </AsyncSection>
    </div>
  );
}

function Venue({
  venue,
  me,
  pending,
  act,
}: {
  venue: GovernanceStatus;
  me: Profile | undefined;
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const client = useDexClient();
  const names: Names = new Map(
    [...venue.candidates, ...venue.traders].map((party) => [party.partyId, party.displayName]),
  );
  const proposal = venue.pools.find((pool) => pool.proposal !== null)?.proposal ?? null;
  const offeredToMe = me?.partyId != null && proposal?.successor === me.partyId;
  // Accepted pools name the successor before the venue acts as it, and nothing changes meanwhile.
  const activating = venue.pools.some((pool) => pool.currentOperator !== venue.activeOperator);

  return (
    <>
      <Card>
        <CardHeader title="Venue operator" />
        <CardContent className="flex flex-col gap-4 p-5">
          <DataList
            items={[
              { label: 'Active operator', value: <Party id={venue.activeOperator} names={names} /> },
              ...(proposal
                ? [{ label: 'Proposed successor', value: <Party id={proposal.successor} names={names} /> }]
                : []),
              ...(activating
                ? [{ label: 'Activation', value: <StatusBadge tone="progress" dot label="Pending" /> }]
                : []),
            ]}
          />
          {me?.role === 'DVV' ? (
            proposal ? (
              <div>
                <Button
                  variant="outline"
                  loading={pending}
                  disabled={pending}
                  onClick={() => void act(() => client.governance.decide('withdraw'))}
                >
                  Withdraw proposal
                </Button>
              </div>
            ) : activating ? null : (
              <Proposal venue={venue} pending={pending} act={act} />
            )
          ) : null}
          {offeredToMe ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <Button
                loading={pending}
                disabled={pending}
                onClick={() => void act(() => client.governance.decide('accept'))}
              >
                Accept
              </Button>
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => void act(() => client.governance.decide('reject'))}
              >
                Reject
              </Button>
              <span className="text-muted-foreground text-xs">
                Accepting makes you the operator of every pool. Each pool stays paused until you resume it.
              </span>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {!activating && me?.partyId != null && me.partyId === venue.activeOperator ? (
        <AccessApproval venue={venue} pending={pending} act={act} />
      ) : null}

      {venue.pools.length === 0 ? (
        <Card padded>
          <EmptyState title="No pools yet" />
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {venue.pools.map((pool) => (
            <PoolCard key={pool.poolId} pool={pool} names={names} />
          ))}
        </div>
      )}
    </>
  );
}

function Proposal({
  venue,
  pending,
  act,
}: {
  venue: GovernanceStatus;
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const client = useDexClient();
  const [chosen, setChosen] = useState('');
  const options = venue.candidates
    .filter((candidate) => candidate.partyId !== venue.activeOperator)
    .map((candidate) => ({ value: candidate.partyId, label: candidate.displayName }));
  const successor = options.some((option) => option.value === chosen) ? chosen : '';

  if (options.length === 0) {
    return <p className="text-muted-foreground text-sm">No other operator is available.</p>;
  }
  return (
    <div className="flex flex-wrap items-end gap-2.5">
      <div className="min-w-60 flex-1">
        <SelectControl
          label="Successor"
          placeholder="Choose an operator"
          options={options}
          value={successor}
          onValueChange={setChosen}
          disabled={pending}
        />
      </div>
      <Button
        loading={pending}
        disabled={pending || successor === ''}
        onClick={() => void act(() => client.governance.propose(successor))}
      >
        Propose for every pool
      </Button>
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
  const [approved, setApproved] = useState<string>();

  async function approve() {
    setApproved(undefined);
    const traderName = venue.traders.find((party) => party.partyId === trader)?.displayName ?? trader;
    const poolName = venue.pools.find((pool) => pool.poolId === poolId)?.name ?? poolId;
    if (await act(() => client.governance.approveAccess(poolId, trader))) {
      setApproved(`${traderName} can now use ${poolName}.`);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Approve access"
        description="Approve a trader for a pool after your own review. Access from a previous operator does not carry over."
      />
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
            disabled={pending || trader === '' || poolId === ''}
            onClick={() => void approve()}
          >
            Approve access
          </Button>
        </div>
        {approved ? (
          <Banner variant="success" size="compact" dismissible={false}>
            {approved}
          </Banner>
        ) : null}
      </CardContent>
    </Card>
  );
}

function PoolCard({ pool, names }: { pool: GovernancePool; names: Names }) {
  return (
    <Card>
      <CardHeader
        title={pool.name}
        actions={<PoolPauseStatus pause={{ paused: pool.paused, pausedAt: null }} />}
      />
      <CardContent className="p-5">
        <DataList
          items={[
            { label: 'Operator', value: <Party id={pool.currentOperator} names={names} /> },
            ...(pool.proposal
              ? [{ label: 'Proposed successor', value: <Party id={pool.proposal.successor} names={names} /> }]
              : []),
            ...(pool.operatorChangePending
              ? [
                  {
                    label: 'Previous requests',
                    // The venue says requests remain, not that their release has started.
                    value: <StatusBadge label={pool.proposal ? 'Waiting for successor' : 'Pending release'} />,
                  },
                ]
              : []),
          ]}
        />
      </CardContent>
    </Card>
  );
}
