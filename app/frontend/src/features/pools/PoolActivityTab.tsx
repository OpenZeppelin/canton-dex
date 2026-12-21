import type {
  DexClient,
  LiquidityRequestState,
  Onboarding,
  PoolSummary,
  SwapRequest,
} from '@canton-dex/client';
import {
  Badge,
  Button,
  Card,
  DataTable,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type BadgeTone,
} from '@openzeppelin/ui-components';
import { ArrowLeftRight, Download, Upload, type LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { ErrorBanner, type AsyncRead } from '../../app/async';
import { DailyRequestsChart, getChartScaleTop } from './DailyRequestsChart';
import {
  countByLocalDay,
  formatGroupedAmount,
  formatRequestResult,
  formatShortPartyId,
  getSwapSettlement,
  listLocalDays,
  type SwapSettlementState,
} from './helpers';
import { usePermittedRead } from './usePermittedRead';
import { usePoolActivity, type PoolRequests } from './usePoolActivity';

/** The ranges of the daily charts, in days. */
const RANGE_DAYS = [7, 30, 90] as const;
type RangeDays = (typeof RANGE_DAYS)[number];
/** The recent activity table shows this many requests on a page. */
const ACTIVITY_PAGE_SIZE = 10;

type RequestKind = 'deposit' | 'withdrawal' | 'swap';

const requestKinds: Record<RequestKind, { label: string; title: string; Icon: LucideIcon; color: string }> = {
  deposit: { label: 'Deposit', title: 'Deposits', Icon: Download, color: 'var(--pool-deposit-color)' },
  withdrawal: { label: 'Withdrawal', title: 'Withdrawals', Icon: Upload, color: 'var(--pool-withdrawal-color)' },
  swap: { label: 'Swap', title: 'Swaps', Icon: ArrowLeftRight, color: 'var(--pool-swap-color)' },
};
const kindOrder = ['deposit', 'withdrawal', 'swap'] as const satisfies readonly RequestKind[];
const allKinds = 'all';
type KindFilter = RequestKind | typeof allKinds;

interface RequestStatus {
  label: string;
  tone: BadgeTone;
  /** The full settlement result, shown on hover. */
  detail: string;
}

/** One request of any kind in the recent activity. */
interface ActivityEntry {
  key: string;
  kind: RequestKind;
  createdAt: string;
  partyId: string;
  traderName: string | undefined;
  amount: string;
  status: RequestStatus;
}

const liquidityResultStatuses = {
  queued: { label: 'Queued', tone: 'warning' },
  deferred: { label: 'Deferred', tone: 'warning' },
  settled: { label: 'Settled', tone: 'success' },
  'not-settled': { label: 'Not settled', tone: 'danger' },
} as const satisfies Record<string, Omit<RequestStatus, 'detail'>>;

function getLiquidityRequestStatus(state: LiquidityRequestState): RequestStatus {
  const detail = formatRequestResult(state);
  if (state.status === 'pending') return { label: 'Unconfirmed', tone: 'neutral', detail };
  return { ...liquidityResultStatuses[state.result.outcome], detail };
}

const swapStatusTones: Record<SwapSettlementState, BadgeTone> = {
  queued: 'warning',
  settling: 'warning',
  deferred: 'warning',
  returning: 'warning',
  skipped: 'danger',
  returned: 'neutral',
  withdrawn: 'neutral',
  settled: 'success',
};

function getSwapStatus(swap: SwapRequest): RequestStatus {
  const { state, label, reason } = getSwapSettlement(swap);
  return { label, tone: swapStatusTones[state], detail: reason ? `${label} (${reason})` : label };
}

/** Each trader's legal name by account and by verified party, from the onboardings. */
function getTraderNames(onboardings: readonly Onboarding[] | undefined) {
  const byAccount = new Map<string, string>();
  const byParty = new Map<string, string>();
  for (const { accountId, verifiedPartyId, application } of onboardings ?? []) {
    byAccount.set(accountId, application.legalName);
    if (verifiedPartyId) byParty.set(verifiedPartyId, application.legalName);
  }
  return {
    find: ({ accountId, partyId }: { accountId?: string; partyId: string }) =>
      (accountId === undefined ? undefined : byAccount.get(accountId)) ?? byParty.get(partyId),
  };
}

/** The requests of every kind in one list, newest first by the time the venue recorded each one. */
function listActivityEntries(
  { deposits, withdrawals, swaps }: PoolRequests,
  { baseSymbol, quoteSymbol }: PoolSummary,
  traderNames: ReturnType<typeof getTraderNames>,
): ActivityEntry[] {
  const entries: ActivityEntry[] = [
    ...deposits.map((request) => ({
      key: `deposit:${request.requestId}`,
      kind: 'deposit' as const,
      createdAt: request.createdAt,
      partyId: request.partyId,
      traderName: traderNames.find({ accountId: request.traderAccountId, partyId: request.partyId }),
      amount: `${formatGroupedAmount(request.baseAmount)} ${baseSymbol} + ${formatGroupedAmount(request.quoteAmount)} ${quoteSymbol}`,
      status: getLiquidityRequestStatus(request),
    })),
    ...withdrawals.map((request) => ({
      key: `withdrawal:${request.requestId}`,
      kind: 'withdrawal' as const,
      createdAt: request.createdAt,
      partyId: request.partyId,
      traderName: traderNames.find({ accountId: request.traderAccountId, partyId: request.partyId }),
      amount: `${formatGroupedAmount(request.lpAmount)} LP`,
      status: getLiquidityRequestStatus(request),
    })),
    ...swaps.map((swap) => ({
      key: `swap:${swap.inputAllocation}`,
      kind: 'swap' as const,
      createdAt: swap.createdAt,
      partyId: swap.partyId,
      traderName: traderNames.find({ partyId: swap.partyId }),
      amount: `${formatGroupedAmount(swap.terms.amountIn)} ${swap.terms.direction === 'BaseToQuote' ? baseSymbol : quoteSymbol}`,
      status: getSwapStatus(swap),
    })),
  ];
  return entries.toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
}

const formatActivityTime = (time: string) =>
  new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * The pool's requests by day and as one list, newest first. The tab reads the pool's history when it opens, refreshes
 * the newest requests every minute and stops reading when it closes.
 */
export function PoolActivityTab({
  client,
  pool,
  onboardings,
}: {
  client: DexClient;
  pool: PoolSummary;
  onboardings: AsyncRead<Onboarding[]>;
}) {
  const activity = usePermittedRead(usePoolActivity(client, pool.poolId));
  const [rangeDays, setRangeDays] = useState<RangeDays>(RANGE_DAYS[0]);
  const [kindFilter, setKindFilter] = useState<KindFilter>(allKinds);
  const [pageIndex, setPageIndex] = useState(0);
  const recentTitleId = useId();
  const requests = activity.data;
  // While loading, the charts and the history keep their frame, so the tab keeps about its final height.
  const loading = !requests && !activity.error;
  const days = listLocalDays(rangeDays, new Date());
  const entries = requests && listActivityEntries(requests, pool, getTraderNames(onboardings.data));
  const shownEntries = entries?.filter(({ kind }) => kindFilter === allKinds || kind === kindFilter) ?? [];
  const lastPageIndex = Math.max(0, Math.ceil(shownEntries.length / ACTIVITY_PAGE_SIZE) - 1);
  const countsByKind = requests && {
    deposit: countByLocalDay(
      requests.deposits.map(({ createdAt }) => createdAt),
      days,
    ),
    withdrawal: countByLocalDay(
      requests.withdrawals.map(({ createdAt }) => createdAt),
      days,
    ),
    swap: countByLocalDay(
      requests.swaps.map(({ createdAt }) => createdAt),
      days,
    ),
  };
  // The three charts share one scale, so their bars compare.
  const scaleTop = countsByKind && getChartScaleTop(Math.max(...Object.values(countsByKind).flat()));

  return (
    <div className="pool-activity">
      <ErrorBanner error={activity.error} title="Could not load the pool activity" onRetry={activity.reload} />
      <div className="pool-section-heading">
        <h2>Daily requests</h2>
        <div role="group" aria-label="Chart range" className="pool-range-picker">
          {RANGE_DAYS.map((range) => (
            <Button
              key={range}
              type="button"
              size="sm"
              variant={range === rangeDays ? 'default' : 'ghost'}
              aria-pressed={range === rangeDays}
              aria-label={`Last ${String(range)} days`}
              onClick={() => {
                setRangeDays(range);
              }}
            >
              {range}D
            </Button>
          ))}
        </div>
      </div>
      {(requests || loading) && (
        <div className="pool-chart-grid">
          {kindOrder.map((kind) => (
            <DailyRequestsChart
              key={kind}
              title={requestKinds[kind].title}
              noun={requestKinds[kind].label.toLowerCase()}
              Icon={requestKinds[kind].Icon}
              color={requestKinds[kind].color}
              days={days}
              counts={countsByKind?.[kind]}
              scaleTop={scaleTop}
            />
          ))}
        </div>
      )}
      {(entries || loading) && (
        <Card className="pool-panel pool-recent-activity">
          <div className="pool-section-heading">
            <h2 id={recentTitleId}>Recent activity</h2>
            <Select
              value={kindFilter}
              disabled={!entries}
              onValueChange={(value) => {
                setKindFilter(kindOrder.find((kind) => kind === value) ?? allKinds);
                setPageIndex(0);
              }}
            >
              <SelectTrigger aria-label="Request type" className="pool-type-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={allKinds}>All types</SelectItem>
                {kindOrder.map((kind) => (
                  <SelectItem key={kind} value={kind}>
                    {requestKinds[kind].title}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DataTable<ActivityEntry>
            aria-labelledby={recentTitleId}
            rows={shownEntries}
            getRowKey={({ key }) => key}
            className="pool-table"
            emptyState={
              loading ? (
                <p role="status" className="pool-muted px-4 py-3">
                  Loading the pool activity…
                </p>
              ) : (
                <p className="pool-muted px-4 py-3">
                  {kindFilter === allKinds
                    ? 'No requests in this pool yet.'
                    : `No ${requestKinds[kindFilter].title.toLowerCase()} in this pool yet.`}
                </p>
              )
            }
            {...(shownEntries.length > ACTIVITY_PAGE_SIZE && {
              pagination: {
                kind: 'client' as const,
                pageIndex: Math.min(pageIndex, lastPageIndex),
                pageSize: ACTIVITY_PAGE_SIZE,
                onPageChange: setPageIndex,
                paginationLabel: 'Recent activity pages',
              },
            })}
            columns={[
              {
                id: 'time',
                header: 'Time',
                cellClassName: 'whitespace-nowrap tabular-nums',
                cell: ({ createdAt }) => <time dateTime={createdAt}>{formatActivityTime(createdAt)}</time>,
              },
              {
                id: 'type',
                header: 'Type',
                cell: ({ kind }) => {
                  const { Icon, label } = requestKinds[kind];
                  return (
                    <span className={`pool-activity-kind pool-activity-${kind}`}>
                      <Icon aria-hidden="true" />
                      {label}
                    </span>
                  );
                },
              },
              {
                id: 'trader',
                header: 'Trader',
                cell: ({ traderName, partyId }) =>
                  traderName ? (
                    <span title={partyId}>{traderName}</span>
                  ) : (
                    <code title={partyId}>{formatShortPartyId(partyId)}</code>
                  ),
              },
              {
                id: 'amount',
                header: 'Amount',
                cellClassName: 'tabular-nums wrap-anywhere',
                cell: ({ amount }) => amount,
              },
              {
                id: 'status',
                header: 'Status',
                cell: ({ status }) => <Badge tone={status.tone} label={status.label} title={status.detail} />,
              },
            ]}
          />
        </Card>
      )}
    </div>
  );
}
