import {
  DexClientError,
  type DexClient,
  type LiquidityRequestKind,
  type LiquidityRequestState,
  type LiquidityRequestStatus,
} from '@canton-dex/client';
import { formatAmounts } from '@canton-dex/shared';
import { Button } from '@openzeppelin/ui-components';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  clearActivityReference,
  listActivityRecords,
  subscribeToActivityIds,
  type ActivityPool,
  type ActivityReference,
} from '../../app/activityReferences';
import { ErrorBanner, useAsync, type AsyncRead } from '../../app/async';
import { formatCount } from '../../app/helpers';
import { LocalTime } from '../../app/LocalTime';
import { useWalletConnection } from '../../app/walletConnection';
import { DefinitionList } from '../pools/DefinitionList';
import { formatGroupedAmount, formatPoolPair, getPoolSymbols, type PoolSymbols } from '../pools/helpers';
import { formatRequestResultNote } from '../pools/LiquidityRequestDetails';
import { RefreshButton, RequestSearchForm } from '../pools/RequestListToolbar';
import { getLiquiditySettlementView, SettlementResult, type RequestSettlementView } from '../pools/RequestSettlement';
import {
  createDateColumn,
  createLinesColumn,
  createSettlementColumn,
  RequestDataTable,
  RequestDetailsDialog,
  RequestTableCard,
  type CellLineTexts,
} from '../pools/RequestTable';

const PAGE_SIZE = 10;
type ActivityKind = ActivityReference['kind'];

export const activityTabs = {
  deposit: { tab: 'Deposits', label: 'Deposit request', noun: 'deposit', plural: 'deposits' },
  withdrawal: { tab: 'Withdrawals', label: 'Withdrawal request', noun: 'withdrawal', plural: 'withdrawals' },
  claim: { tab: 'Faucet claims', label: 'Faucet claim', noun: 'faucet claim', plural: 'faucet claims' },
} satisfies Record<ActivityKind, { tab: string; label: string; noun: string; plural: string }>;

const checkingView: RequestSettlementView = {
  label: 'Checking…',
  tone: 'neutral',
  holding: '',
  detail: 'Checking…',
};
const unknownView: RequestSettlementView = {
  label: 'Unknown',
  tone: 'neutral',
  holding: 'Could not check',
  detail: 'Unknown',
};
const expiredView: RequestSettlementView = {
  label: 'Expired',
  tone: 'danger',
  holding: 'Not recorded',
  detail: 'Expired before Canton recorded the allocations',
};
const unrecordedClaimView: RequestSettlementView = {
  label: 'Pending',
  tone: 'warning',
  holding: 'Not recorded',
  detail: 'Canton has not recorded this claim',
};
const unavailableView: RequestSettlementView = {
  label: 'Request unavailable',
  tone: 'neutral',
  holding: 'Unknown',
  detail: 'The venue has no prepared request with this ID for your account',
};

/**
 * Names the tokens of a request whose pool this browser did not record, such as a record from an earlier version of
 * this app. The status reply names no pool, so the amounts say only which side of the pool they come from.
 */
const unrecordedSymbols: PoolSymbols = { baseSymbol: 'base token', quoteSymbol: 'quote token' };

/**
 * Whether the venue has no prepared request with this ID for the account, such as after a reset of its data. A 404 does
 * not prove that the request expired, that Canton rejected it or that it locked no funds, so the reference stays and
 * the trader can check it again.
 */
const isUnavailableRequest = (error: Error | undefined) =>
  error instanceof DexClientError && error.kind === 'http' && error.status === 404;

/** The venue's status of one recorded request, or what stops this browser from reading it. */
type StatusRead = Pick<AsyncRead<LiquidityRequestStatus>, 'data' | 'error' | 'reload'>;

/** A recorded request is checked again until its result is final. */
function isRecheckNeeded(status: LiquidityRequestStatus) {
  if (status.outcome !== 'confirmed') return status.outcome === 'pending';
  const { result } = status;
  return !(result.outcome === 'settled' || (result.outcome === 'not-settled' && result.funds !== 'returning'));
}

/** The request as the operator's lists show it, or undefined once it expired before Canton recorded it. */
function toLiquidityRequestState(status: LiquidityRequestStatus): LiquidityRequestState | undefined {
  if (status.outcome === 'confirmed') return { status: 'confirmed', result: status.result };
  return status.outcome === 'pending' ? { status: 'pending' } : undefined;
}

const findSettledResult = (status: LiquidityRequestStatus | undefined) =>
  status?.outcome === 'confirmed' && status.result.outcome === 'settled' ? status.result : undefined;

function getLiquidityActivityView(kind: LiquidityRequestKind, read: StatusRead | undefined): RequestSettlementView {
  const status = read?.data;
  if (!status) {
    if (!read?.error) return checkingView;
    return isUnavailableRequest(read.error) ? unavailableView : unknownView;
  }
  const state = toLiquidityRequestState(status);
  if (!state) return expiredView;
  const view = getLiquiditySettlementView(kind, state);
  return state.status === 'pending' ? { ...view, detail: 'Waiting for Canton to record the allocations' } : view;
}

/**
 * Reads the status of one recorded request until it is final, and reports each read to the table. A row that stays on
 * the page after a search keeps its read, so the search reads nothing again.
 */
function LiquidityStatusCheck({
  client,
  kind,
  id,
  refreshes,
  onRead,
}: {
  client: DexClient;
  kind: LiquidityRequestKind;
  id: string;
  refreshes: number;
  /** Receives each read, and undefined once the row leaves the page. */
  onRead: (id: string, read: StatusRead | undefined) => void;
}) {
  const check =
    kind === 'deposit' ? client.depositRequests.reconcileDeposit : client.withdrawalRequests.reconcileWithdrawal;
  const { data, error, reload } = useAsync((signal) => check(id, { signal }), {
    pollWhile: isRecheckNeeded,
    reloadKey: refreshes,
  });
  useEffect(() => {
    onRead(id, { data, error, reload });
  }, [id, data, error, reload, onRead]);
  useEffect(
    () => () => {
      onRead(id, undefined);
    },
    [id, onRead],
  );
  return null;
}

/** The reference of a recorded deposit or withdrawal, which opens its pool, its status, its result and Check again. */
function LiquidityActivityReference({
  kind,
  id,
  pool,
  read,
}: {
  kind: LiquidityRequestKind;
  id: string;
  pool: ActivityPool | undefined;
  read: StatusRead | undefined;
}) {
  const view = getLiquidityActivityView(kind, read);
  const state = read?.data && toLiquidityRequestState(read.data);
  const settled = findSettledResult(read?.data);
  const unavailable = !read?.data && isUnavailableRequest(read?.error);
  return (
    <RequestDetailsDialog
      name={activityTabs[kind].label}
      reference={id}
      settlement={view}
      caption={
        settled && (
          <>
            Settled on <LocalTime time={settled.settledAt} />
          </>
        )
      }
    >
      <DefinitionList
        rows={[
          ['Request ID', <code key="id">{id}</code>],
          ['Pool', pool ? formatPoolPair(pool) : 'Not recorded in this browser'],
          ...(pool ? ([['Pool ID', <code key="pool">{pool.poolId}</code>]] as const) : []),
          ...(view.holding ? ([['Lock status', view.holding]] as const) : []),
        ]}
      />
      <SettlementResult
        settlement={view}
        note={state && formatRequestResultNote(kind, state, pool ?? unrecordedSymbols)}
      >
        {read && unavailable && (
          <>
            <p>
              This can occur after a reset of the venue’s data. It does not show whether the request expired, whether
              Canton rejected it or whether it locked funds. This browser keeps the reference, so you can check again.
            </p>
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={read.reload}>
              Check again
            </Button>
          </>
        )}
        {read && !unavailable && (
          <ErrorBanner error={read.error} title="Could not check the status" onRetry={read.reload} />
        )}
        {read?.data && isRecheckNeeded(read.data) && !read.error && (
          <Button type="button" variant="outline" size="sm" className="self-start" onClick={read.reload}>
            Check again
          </Button>
        )}
      </SettlementResult>
    </RequestDetailsDialog>
  );
}

/** Settled amounts, base first, in the symbols of the recorded pool. */
function formatSettledAmountLines(
  { baseAmount, quoteAmount }: { baseAmount: string; quoteAmount: string },
  pool: PoolSymbols,
) {
  const { base, quote } = getPoolSymbols(pool);
  return [`${formatGroupedAmount(baseAmount)} ${base}`, `${formatGroupedAmount(quoteAmount)} ${quote}`] as const;
}

/**
 * The recorded deposits or withdrawals of one page. Each row reads its own status, outside its details, so opening
 * and closing them reads nothing.
 */
function LiquidityActivityTable({
  client,
  kind,
  ids,
  refreshes,
  empty,
  findPool,
}: {
  client: DexClient;
  kind: LiquidityRequestKind;
  ids: readonly string[];
  refreshes: number;
  empty: string;
  /** The pool that this browser recorded for the request, if any. */
  findPool: (id: string) => ActivityPool | undefined;
}) {
  const [reads, setReads] = useState<ReadonlyMap<string, StatusRead>>(new Map());
  const onRead = useCallback((id: string, read: StatusRead | undefined) => {
    setReads((current) => {
      const next = new Map(current);
      if (read) next.set(id, read);
      else next.delete(id);
      return next;
    });
  }, []);
  const getSettled = (id: string) => findSettledResult(reads.get(id)?.data);
  const pair = createLinesColumn<string>('pool', 'Pool', (id) => {
    const recorded = findPool(id);
    return recorded && ([formatPoolPair(recorded)] satisfies CellLineTexts);
  });
  const amounts = createLinesColumn<string>('amounts', kind === 'deposit' ? 'Deposited' : 'Received', (id) => {
    const settled = getSettled(id);
    return settled && formatSettledAmountLines(settled, findPool(id) ?? unrecordedSymbols);
  });
  const lp = {
    ...createLinesColumn<string>('lp', kind === 'deposit' ? 'LP received' : 'LP redeemed', (id) => {
      const settled = getSettled(id);
      return settled ? ([`${formatGroupedAmount(settled.lpAmount)} LP`] satisfies CellLineTexts) : undefined;
    }),
    cellClassName: 'request-table-figure',
  };
  return (
    <>
      {ids.map((id) => (
        <LiquidityStatusCheck key={id} client={client} kind={kind} id={id} refreshes={refreshes} onRead={onRead} />
      ))}
      <RequestDataTable<string>
        name={{ 'aria-label': activityTabs[kind].tab }}
        rows={ids}
        getRowKey={(id) => id}
        empty={empty}
        columns={[
          {
            id: 'request',
            header: 'Request',
            headerClassName: 'request-table-col-request',
            cell: (id) => <LiquidityActivityReference kind={kind} id={id} pool={findPool(id)} read={reads.get(id)} />,
          },
          pair,
          ...(kind === 'deposit' ? [amounts, lp] : [lp, amounts]),
          createSettlementColumn<string>('Settlement', (id) => getLiquidityActivityView(kind, reads.get(id))),
          createDateColumn<string>('settled', 'Settled', (id) => getSettled(id)?.settledAt),
        ]}
      />
    </>
  );
}

/** The faucet claims of one page, with one read of their receipts. */
function ClaimActivityTable({
  client,
  ids,
  refreshes,
  empty,
}: {
  client: DexClient;
  ids: readonly string[];
  refreshes: number;
  empty: string;
}) {
  const { data, error, reload } = useAsync((signal) => client.faucet.listClaims(ids, { signal }), {
    enabled: ids.length > 0,
    reloadKey: refreshes,
  });
  const receipts = new Map(data?.map(({ grantId, amounts }) => [grantId, amounts]));
  const getClaimView = (id: string): RequestSettlementView => {
    const amounts = receipts.get(id);
    if (error) return unknownView;
    if (!amounts) return data ? unrecordedClaimView : checkingView;
    const detail = `Claimed ${formatAmounts(amounts)}`;
    return { label: 'Claimed', tone: 'success', holding: 'Recorded by Canton', detail };
  };
  const { label, tab } = activityTabs.claim;
  return (
    <>
      {error && (
        <div className="request-table-notice">
          <ErrorBanner error={error} title="Could not check the status" onRetry={reload} />
        </div>
      )}
      <RequestDataTable<string>
        name={{ 'aria-label': tab }}
        rows={ids}
        getRowKey={(id) => id}
        empty={empty}
        columns={[
          {
            id: 'request',
            header: 'Claim',
            headerClassName: 'request-table-col-request',
            cell: (id) => {
              const view = getClaimView(id);
              const recheck = !error && data !== undefined && !receipts.has(id);
              return (
                <RequestDetailsDialog name={label} subject="claim" reference={id} settlement={view}>
                  <DefinitionList
                    rows={[
                      ['Claim ID', <code key="id">{id}</code>],
                      ['Status', view.detail],
                    ]}
                  />
                  <ErrorBanner error={error} title="Could not check the status" onRetry={reload} />
                  {recheck && (
                    <Button type="button" variant="outline" size="sm" className="self-start" onClick={reload}>
                      Check again
                    </Button>
                  )}
                </RequestDetailsDialog>
              );
            },
          },
          createLinesColumn<string>('claimed', 'Amounts', (id) => {
            const [first, ...others] = (receipts.get(id) ?? []).map(
              ({ amount, instrumentId }) => `${formatGroupedAmount(amount)} ${instrumentId}`,
            );
            return first === undefined ? undefined : ([first, ...others] satisfies CellLineTexts);
          }),
          createSettlementColumn<string>('Status', getClaimView),
        ]}
      />
    </>
  );
}

/**
 * The deposits, withdrawals or faucet claims that this browser recorded for the account, newest record first, a page
 * at a time. The search filters the recorded IDs here. Refresh reads the status of the page again.
 */
export function RecordedActivity({ client, kind }: { client: DexClient; kind: ActivityKind }) {
  const { identity, cip103Wallet } = useWalletConnection();
  const [records, setRecords] = useState(() => listActivityRecords(identity, kind));
  useEffect(
    () =>
      subscribeToActivityIds(identity, kind, () => {
        setRecords(listActivityRecords(identity, kind));
      }),
    [identity, kind],
  );
  const ids = useMemo(() => records.map(({ id }) => id), [records]);
  const pools = useMemo(
    () => new Map(records.flatMap(({ id, pool }) => (pool ? [[id, pool] as const] : []))),
    [records],
  );
  const [search, setSearch] = useState('');
  const [refreshes, setRefreshes] = useState(0);
  const [selectedPage, setSelectedPage] = useState(0);
  const matchingIds = search ? ids.filter((id) => id.toLowerCase().includes(search.toLowerCase())) : ids;
  const lastPage = Math.max(0, Math.ceil(matchingIds.length / PAGE_SIZE) - 1);
  const page = Math.min(selectedPage, lastPage);
  const pageIds = matchingIds.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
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
  }, [cip103Wallet, identity, kind, ids, page, search]);
  const { tab, noun, plural } = activityTabs[kind];
  const empty = search ? `No matching ${plural}.` : `No ${plural} recorded in this browser.`;
  return (
    <RequestTableCard
      search={
        <RequestSearchForm
          onSearch={(text) => {
            setSearch(text.trim());
            setSelectedPage(0);
          }}
          label={`Search ${plural}`}
          searchLabel={`Search ${plural} by ID`}
          placeholder="Search by ID"
          maxLength={undefined}
        />
      }
      count={`${formatCount(matchingIds.length, noun)} ${search ? 'found' : 'recorded'}`}
      refresh={
        <RefreshButton
          onRefresh={() => {
            setRefreshes((count) => count + 1);
          }}
        />
      }
    >
      {kind === 'claim' ? (
        <ClaimActivityTable
          key={JSON.stringify(pageIds)}
          client={client}
          ids={pageIds}
          refreshes={refreshes}
          empty={empty}
        />
      ) : (
        <LiquidityActivityTable
          client={client}
          kind={kind}
          ids={pageIds}
          refreshes={refreshes}
          empty={empty}
          findPool={(id) => pools.get(id)}
        />
      )}
      <div className="request-table-footer activity-table-footer">
        <p className="request-table-note">
          This browser records the {plural} that it sends for your account, newest record first. It cannot show{' '}
          {plural} from another browser or device.
        </p>
        {lastPage > 0 && (
          <nav aria-label={`${tab} pages`} className="flex gap-2">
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
    </RequestTableCard>
  );
}
