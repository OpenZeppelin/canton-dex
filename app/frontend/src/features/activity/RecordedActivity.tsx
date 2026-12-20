import type { DexClient, LiquidityRequestStatus } from '@canton-dex/client';
import { formatAmounts } from '@canton-dex/shared';
import { Button, Card } from '@openzeppelin/ui-components';
import { useEffect, useState } from 'react';
import {
  clearActivityReference,
  listActivityIds,
  subscribeToActivityIds,
  type ActivityReference,
} from '../../app/activityReferences';
import { ErrorBanner, useAsync } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { DefinitionList } from '../pools/DefinitionList';
import { formatRequestResult } from '../pools/helpers';

const PAGE_SIZE = 10;
type ActivityKind = ActivityReference['kind'];

export const activityTabs = {
  deposit: { tab: 'Deposits', label: 'Deposit request', plural: 'deposits' },
  withdrawal: { tab: 'Withdrawals', label: 'Withdrawal request', plural: 'withdrawals' },
  claim: { tab: 'Faucet claims', label: 'Faucet claim', plural: 'faucet claims' },
} satisfies Record<ActivityKind, { tab: string; label: string; plural: string }>;

interface ActivityStatus {
  text: string;
  recheck?: boolean;
}

const liquidityStatuses: Record<Exclude<LiquidityRequestStatus['outcome'], 'confirmed'>, ActivityStatus> = {
  pending: { text: 'Waiting for Canton to record the allocations', recheck: true },
  expired: { text: 'Expired before Canton recorded the allocations' },
};

/** A recorded request shows its result, and is checked again until the result is final. */
function getLiquidityActivityStatus(status: LiquidityRequestStatus): ActivityStatus {
  if (status.outcome !== 'confirmed') return liquidityStatuses[status.outcome];
  const { result } = status;
  const final = result.outcome === 'settled' || (result.outcome === 'not-settled' && result.funds !== 'returning');
  return { text: formatRequestResult({ status: 'confirmed', result }), recheck: !final };
}

function ActivityRow({
  label,
  id,
  status,
  onCheck,
  error,
}: {
  label: string;
  id: string;
  status: ActivityStatus | undefined;
  onCheck: () => void;
  error?: Error | undefined;
}) {
  return (
    <li>
      <Card role="group" aria-label={`${label} ${id}`} className="grid min-w-0 gap-3 rounded-3xl p-5">
        <h3 className="text-base font-semibold">{label}</h3>
        <DefinitionList
          rows={[
            ['ID', <code className="text-xs">{id}</code>],
            ['Status', status?.text ?? (error ? 'Unknown' : 'Checking…')],
          ]}
        />
        <ErrorBanner error={error} title="Could not check the status" onRetry={onCheck} />
        {status?.recheck && !error && (
          <Button variant="outline" size="sm" className="justify-self-start" onClick={onCheck}>
            Check again
          </Button>
        )}
      </Card>
    </li>
  );
}

function LiquidityActivityRow({
  client,
  kind,
  id,
}: {
  client: DexClient;
  kind: Exclude<ActivityKind, 'claim'>;
  id: string;
}) {
  const check =
    kind === 'deposit' ? client.depositRequests.reconcileDeposit : client.withdrawalRequests.reconcileWithdrawal;
  const { data, error, reload } = useAsync(async (signal) => getLiquidityActivityStatus(await check(id, { signal })), {
    pollWhile: (status) => status.recheck === true,
  });
  return <ActivityRow label={activityTabs[kind].label} id={id} status={data} onCheck={reload} error={error} />;
}

function ClaimActivityPage({ client, ids }: { client: DexClient; ids: readonly string[] }) {
  const { data, error, reload } = useAsync((signal) => client.faucet.listClaims(ids, { signal }));
  const receipts = new Map(data?.map(({ grantId, amounts }) => [grantId, amounts]));
  const { label, tab } = activityTabs.claim;
  return (
    <>
      <ErrorBanner error={error} title="Could not check the status" onRetry={reload} />
      <ul aria-label={tab} className="grid gap-4">
        {ids.map((id) => {
          const amounts = receipts.get(id);
          const status = error
            ? { text: 'Unknown' }
            : amounts
              ? { text: 'Claimed ' + formatAmounts(amounts) }
              : data
                ? { text: 'Canton has not recorded this claim', recheck: true }
                : undefined;
          return <ActivityRow key={id} label={label} id={id} status={status} onCheck={reload} />;
        })}
      </ul>
    </>
  );
}

export function RecordedActivity({ client, kind }: { client: DexClient; kind: ActivityKind }) {
  const { identity, cip103Wallet } = useWalletConnection();
  const [ids, setIds] = useState(() => listActivityIds(identity, kind));
  useEffect(
    () =>
      subscribeToActivityIds(identity, kind, () => {
        setIds(listActivityIds(identity, kind));
      }),
    [identity, kind],
  );
  const [selectedPage, setSelectedPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(ids.length / PAGE_SIZE) - 1);
  const page = Math.min(selectedPage, lastPage);
  const pageIds = ids.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  useEffect(() => {
    if (!cip103Wallet?.watchRejection) return;
    const stops: (() => void)[] = [];
    for (const id of pageIds) {
      stops.push(
        cip103Wallet.watchRejection(id, () => {
          clearActivityReference(identity, { kind, id });
        }),
      );
    }
    return () => {
      for (const stop of stops) stop();
    };
  }, [cip103Wallet, identity, kind, ids, page]);
  const { tab, plural } = activityTabs[kind];
  return (
    <div className="flex flex-col gap-6">
      <p className="text-muted-foreground text-sm">
        This browser records the {plural} that it sends for your account, newest record first. It cannot show {plural}{' '}
        from another browser or device.
      </p>
      {pageIds.length === 0 ? (
        <p>No {plural} recorded in this browser.</p>
      ) : kind === 'claim' ? (
        <ClaimActivityPage key={JSON.stringify(pageIds)} client={client} ids={pageIds} />
      ) : (
        <ul aria-label={tab} className="grid gap-4">
          {pageIds.map((id) => (
            <LiquidityActivityRow key={id} client={client} kind={kind} id={id} />
          ))}
        </ul>
      )}
      {lastPage > 0 && (
        <nav aria-label={`${tab} pages`} className="flex justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={page === 0}
            onClick={() => {
              setSelectedPage(page - 1);
            }}
          >
            Newer
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={page === lastPage}
            onClick={() => {
              setSelectedPage(page + 1);
            }}
          >
            Older
          </Button>
        </nav>
      )}
    </div>
  );
}
