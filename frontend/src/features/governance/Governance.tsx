import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useDexClient, useSession, useSignedInClient } from '../../app/runtime';
import { useAction, useAsync, type AsyncResult } from '../../app/useAsync';
import { useNotificationPublish } from '../../app/notifications';
import type { GovernanceStatus, Profile } from '../../lib/api/types';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { SelectControl, TextControl } from '../../ui/Field';
import { Mono } from '../../ui/Mono';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection } from '../../ui/States';

export type Names = ReadonlyMap<string, string>;

export function namesOf(venue: GovernanceStatus): Names {
  return new Map(
    [...venue.candidates, ...venue.traders].map((party) => [party.partyId, party.displayName]),
  );
}

export function PendingBadge() {
  return <StatusBadge tone="progress" dot label="Pending" />;
}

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
 * The controls of the venue-wide operator change, for the DVV and the operators.
 *
 * Each control shows only to the party the venue lets use it. The venue checks
 * every change again, so a hidden control is no permission. Each pool's own
 * state is on the active successions page.
 */
export function OperatorSuccession({ status }: { status: AsyncResult<GovernanceStatus> }) {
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
      <PageHeader title="Operator succession" />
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
  const names = namesOf(venue);
  const proposals = venue.pools.flatMap((pool) => (pool.proposal ? [pool.proposal] : []));
  const successors = [...new Set(proposals.map((proposal) => proposal.successor))];
  const proposed = proposals.length > 0;
  // A decision covers every pool at once, so it is this successor's only when every pool offers it.
  const offeredToMe =
    me?.partyId != null &&
    venue.pools.length > 0 &&
    venue.pools.every((pool) => pool.proposal?.successor === me.partyId);
  // Accepted pools name the successor before the venue acts as it, and nothing changes meanwhile.
  const activating = venue.pools.some((pool) => pool.currentOperator !== venue.activeOperator);
  return (
    <>
      <Card>
        <CardHeader title="Venue operator" />
        <CardContent className="flex flex-col gap-4 p-5">
          <DataList
            items={[
              { label: 'Backend operator', value: <Party id={venue.activeOperator} names={names} /> },
              ...(proposed
                ? [
                    { label: 'Proposal', value: <PendingBadge /> },
                    {
                      label: successors.length === 1 ? 'Proposed successor' : 'Proposed successors',
                      value: (
                        <span className="flex flex-col gap-1.5">
                          {successors.map((successor) => (
                            <Party key={successor} id={successor} names={names} />
                          ))}
                        </span>
                      ),
                    },
                  ]
                : []),
              ...(activating ? [{ label: 'Activation', value: <PendingBadge /> }] : []),
            ]}
          />
          {me?.role === 'DVV' ? (
            proposed ? (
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
              <Proposal pending={pending} act={act} />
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
            </div>
          ) : null}
        </CardContent>
      </Card>

      {!activating && me?.partyId != null && me.partyId === venue.activeOperator ? (
        <AccessApproval venue={venue} pending={pending} act={act} />
      ) : null}
    </>
  );
}

function Proposal({
  pending,
  act,
}: {
  pending: boolean;
  act: (work: () => Promise<void>) => Promise<boolean>;
}) {
  const client = useDexClient();
  const [chosen, setChosen] = useState('');
  const successor = chosen.trim();
  const reasonId = useId();

  return (
    <div className="flex flex-wrap items-end gap-2.5">
      <div className="min-w-60 flex-1">
        <TextControl
          label="Successor party"
          placeholder="Party ID"
          value={chosen}
          onChange={(event) => setChosen(event.target.value)}
          disabled={pending}
        />
      </div>
      <Button
        loading={pending}
        disabled={pending || successor === ''}
        aria-describedby={successor === '' ? reasonId : undefined}
        onClick={() => void act(() => client.governance.propose(successor))}
      >
        Propose for every pool
      </Button>
      {successor === '' ? (
        <p id={reasonId} className="basis-full text-muted-foreground text-xs">Enter the successor party ID.</p>
      ) : null}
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
      : trader === '' || poolId === ''
        ? 'Choose a trader and a pool.'
        : undefined;

  async function approve() {
    const traderName = venue.traders.find((party) => party.partyId === trader)?.displayName ?? 'Trader';
    const poolName = venue.pools.find((pool) => pool.poolId === poolId)?.name ?? 'the selected pool';
    if (await act(() => client.governance.approveAccess(poolId, trader))) {
      publish([{
        id: `access:${poolId}:${trader}:${crypto.randomUUID()}`,
        title: 'Pool access approved',
        detail: `${traderName} can now use ${poolName}.`,
        tone: 'success',
        destination: 'operator-succession',
      }]);
    }
  }

  return (
    <Card>
      <CardHeader title="Approve access" />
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
