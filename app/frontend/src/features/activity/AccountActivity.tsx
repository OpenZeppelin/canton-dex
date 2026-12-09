import type { DexClient, LiquidityRequestStatus } from '@canton-dex/client';
import { formatAmounts } from '@canton-dex/shared';
import { Button, Card, Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { listActivityIds, subscribeToActivityIds, type ActivityReference } from '../../app/activityReferences';
import { ErrorBanner, useAsync } from '../../app/async';
import { accountActivityHash } from '../../app/helpers';
import { useWalletConnection } from '../../app/walletConnection';
import { DefinitionList } from '../pools/DefinitionList';
import { SwapActivity } from '../pools/SwapActivity';

/** The rows that one page shows, so a long record never starts an unbounded burst of status checks. */
const PAGE_SIZE = 10;

/** A status as the trader reads it. `recheck` is true while a later check can still change it. */
interface ActivityStatus {
  text: string;
  recheck: boolean;
}

/** A confirmed request proves that Canton created its allocations. It stays confirmed after settlement. */
const liquidityStatuses: Record<LiquidityRequestStatus['outcome'], ActivityStatus> = {
  pending: { text: 'Waiting for Canton to record the allocations', recheck: true },
  confirmed: { text: 'Allocations recorded', recheck: false },
  expired: { text: 'Expired before Canton recorded the allocations', recheck: false },
};

const recordedActivities: Record<
  ActivityReference['kind'],
  {
    tab: string;
    label: string;
    plural: string;
    loadStatus: (client: DexClient, id: string, signal: AbortSignal) => Promise<ActivityStatus>;
  }
> = {
  deposit: {
    tab: 'Deposits',
    label: 'Deposit request',
    plural: 'deposits',
    loadStatus: async (client, id, signal) =>
      liquidityStatuses[(await client.depositRequests.reconcileDeposit(id, { signal })).outcome],
  },
  withdrawal: {
    tab: 'Withdrawals',
    label: 'Withdrawal request',
    plural: 'withdrawals',
    loadStatus: async (client, id, signal) =>
      liquidityStatuses[(await client.withdrawalRequests.reconcileWithdrawal(id, { signal })).outcome],
  },
  claim: {
    tab: 'Faucet claims',
    label: 'Faucet claim',
    plural: 'faucet claims',
    loadStatus: async (client, id, signal) => {
      const claim = await client.faucet.loadClaim(id, { signal });
      return claim
        ? { text: 'Claimed ' + formatAmounts(claim.amounts), recheck: false }
        : { text: 'Canton has not recorded this claim', recheck: true };
    },
  },
};

const recordedKinds = ['deposit', 'withdrawal', 'claim'] as const;

/** One recorded operation with the status that the venue gives for its ID. */
function RecordedActivityItem({
  client,
  kind,
  id,
}: {
  client: DexClient;
  kind: ActivityReference['kind'];
  id: string;
}) {
  const { label, loadStatus } = recordedActivities[kind];
  const status = useAsync((signal) => loadStatus(client, id, signal));
  return (
    <Card role="group" aria-label={`${label} ${id}`} className="grid min-w-0 gap-3 rounded-3xl p-5">
      <h3 className="text-base font-semibold">{label}</h3>
      <DefinitionList
        rows={[
          ['ID', <code className="text-xs">{id}</code>],
          ['Status', status.data?.text ?? (status.error ? 'Unknown' : 'Checking…')],
        ]}
      />
      <ErrorBanner error={status.error} title="Could not check the status" onRetry={status.reload} />
      {status.data?.recheck && !status.error && (
        <Button variant="outline" size="sm" className="justify-self-start" onClick={status.reload}>
          Check again
        </Button>
      )}
    </Card>
  );
}

/** The operations of one kind that this browser recorded for the account, one page at a time. */
function RecordedActivity({ client, kind }: { client: DexClient; kind: ActivityReference['kind'] }) {
  const { identity } = useWalletConnection();
  const [ids, setIds] = useState(() => listActivityIds(identity, kind));
  // A row that stays keeps its status, so only a new ID starts a check.
  useEffect(
    () =>
      subscribeToActivityIds(identity, kind, () => {
        setIds(listActivityIds(identity, kind));
      }),
    [identity, kind],
  );
  const [shown, setShown] = useState(PAGE_SIZE);
  const { tab, plural } = recordedActivities[kind];
  return (
    <div className="flex flex-col gap-6">
      <p className="text-muted-foreground text-sm">
        This browser records the {plural} that it sends for your account, newest record first. It cannot show {plural}{' '}
        from another browser or device.
      </p>
      {ids.length === 0 ? (
        <p>No {plural} recorded in this browser.</p>
      ) : (
        <ul aria-label={tab} className="grid gap-4">
          {ids.slice(0, shown).map((id) => (
            <li key={id}>
              <RecordedActivityItem client={client} kind={kind} id={id} />
            </li>
          ))}
        </ul>
      )}
      {ids.length > shown && (
        <Button
          type="button"
          variant="secondary"
          className="self-center"
          onClick={() => {
            setShown(shown + PAGE_SIZE);
          }}
        >
          Load more
        </Button>
      )}
    </div>
  );
}

/**
 * The trader's activity on the Account page. The venue lists the account's swaps. It has no trader list of deposits,
 * withdrawals or faucet claims, so those tabs check the IDs that this browser recorded.
 */
export function AccountActivity({ client }: { client: DexClient }) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [tab, setTab] = useState('swaps');
  useEffect(() => {
    const focusOnLink = () => {
      if (window.location.hash === accountActivityHash) heading.current?.focus();
    };
    focusOnLink();
    window.addEventListener('hashchange', focusOnLink);
    return () => {
      window.removeEventListener('hashchange', focusOnLink);
    };
  }, []);
  return (
    <section id={accountActivityHash.slice(1)} aria-labelledby={headingId} className="venue-workspace">
      <h2 id={headingId} ref={heading} tabIndex={-1}>
        Activity
      </h2>
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Activity">
          <TabsTrigger value="swaps">Swaps</TabsTrigger>
          {recordedKinds.map((kind) => (
            <TabsTrigger key={kind} value={kind}>
              {recordedActivities[kind].tab}
            </TabsTrigger>
          ))}
        </TabsList>
        {/* The swaps stay mounted, so a withdrawal in progress survives a change of tab. */}
        <TabsContent value="swaps" forceMount hidden={tab !== 'swaps'}>
          <SwapActivity client={client} />
        </TabsContent>
        {recordedKinds.map((kind) => (
          <TabsContent key={kind} value={kind}>
            <RecordedActivity client={client} kind={kind} />
          </TabsContent>
        ))}
      </Tabs>
    </section>
  );
}
