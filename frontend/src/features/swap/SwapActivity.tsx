import { Banner, CardContent, DataTable, LoadingButton as Button } from '@openzeppelin/ui-components';
import { NUMERIC } from '../../ui/table';
import { useId, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAsync, useChange, type AsyncResult } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import type { Swap, SwapActivity as SwapActivityPage, TokenBalance } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { formatDateTime, shortContract, swapStatusLabels, swapStatusTones } from '../../lib/labels';
import { newestRequest } from '../../lib/requestSnapshot';
import { Mono, References } from '../../ui/Mono';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { DetailDialog } from '../../ui/DetailDialog';
import { AsyncSection, EmptyState } from '../../ui/States';
import { walletMessage, type WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { lacksPoolAccess } from '../onboarding/progress';
import { useSwapReclaim } from './reclaim';
import { balanceOf, hasPendingSwapOperation, instrumentLabel, lifecycle, signatureLapsed, swapFinished } from './terms';

/** True while any request on the page can still change, which is when to keep reading. */
export function hasOutstanding(page: SwapActivityPage): boolean {
  return page.items.some((swap) => !swapFinished(swap) && !signatureLapsed(swap));
}

/** Portfolio history keeps its own cursor; balances follow confirmed lifecycle changes. */
export function SwapHistory({
  balances,
  signer,
  openPoolIds,
  onHoldingsChange,
  requestId,
}: {
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  onHoldingsChange: () => void;
  requestId?: string;
}) {
  const client = useDexClient();
  const [trail, setTrail] = useState<readonly string[]>([]);
  const cursor = trail.at(-1);
  const activity = useAsync((signal) => client.swaps.activity({ limit: 20, cursor }, { signal }), [client, cursor], {
    pollWhile: hasOutstanding,
    intervalMs: (page) => pollingInterval(page?.items.some(hasPendingSwapOperation) ?? false),
  });
  useChange(lifecycle(activity.data), onHoldingsChange);
  return (
    <SwapActivity
      activity={activity}
      requestId={requestId}
      balances={balances}
      signer={signer}
      openPoolIds={openPoolIds}
      recovering={undefined}
      olderCursor={activity.data?.nextCursor ?? undefined}
      canShowNewer={trail.length > 0}
      onShowOlder={(next) => setTrail((seen) => [...seen, next])}
      onShowNewer={() => setTrail((seen) => seen.slice(0, -1))}
      onReclaimed={() => {
        activity.reload();
        onHoldingsChange();
      }}
    />
  );
}

/** The instrument's own precision, where the venue reported a balance for it. */
function decimalsOf(balances: readonly TokenBalance[], instrument: Swap['inputInstrument']): number | undefined {
  return balanceOf(balances, instrument)?.decimals;
}

/** Paged venue history, with a direct read for a request opened from holdings. */
export function SwapActivity({
  activity,
  balances,
  signer,
  openPoolIds,
  recovering,
  olderCursor,
  canShowNewer,
  onShowOlder,
  onShowNewer,
  onReclaimed,
  closed = [],
  requestId,
}: {
  activity: AsyncResult<SwapActivityPage>;
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  /** A request that was sent but has not appeared here yet. */
  recovering: string | undefined;
  /** The cursor to the page before this one, where there is one. */
  olderCursor: string | undefined;
  canShowNewer: boolean;
  onShowOlder: (cursor: string) => void;
  onShowNewer: () => void;
  onReclaimed: () => void;
  /** Requests the venue has refused to sign again, before their deadline shows it. */
  closed?: readonly string[];
  requestId?: string;
}) {
  const client = useDexClient();
  const selected = useAsync((signal) => client.swaps.get(requestId!, { signal }), [client, requestId], {
    enabled: requestId !== undefined,
    pollWhile: (swap) => !swapFinished(swap) && !signatureLapsed(swap),
    intervalMs: (swap) => pollingInterval(hasPendingSwapOperation(swap)),
    retryInitialError: true,
  });
  const selectedRequest = newestRequest(
    selected.data?.swapId === requestId ? selected.data : undefined,
    activity.data?.items.find((swap) => swap.swapId === requestId),
  );
  useChange(
    selectedRequest
      ? `${selectedRequest.swapId}:${selectedRequest.status}:${selectedRequest.amountOut ?? ''}:${selectedRequest.canWithdraw}`
      : undefined,
    onReclaimed,
  );
  const swapActivityTitle = useId();
  const now = useNow(
    activity.data?.items.some((swap) => swap.status === 'PREPARED' && !signatureLapsed(swap)) ?? false,
  );
  const [reclaiming, setReclaiming] = useState<string>();
  const reclaim = useSwapReclaim(signer, balances, openPoolIds);
  const detail = (swap: Swap, autoOpen = false) => (
    <SwapDetail
      key={swap.swapId}
      swap={swap}
      balances={balances}
      busy={reclaim.pending && reclaiming === swap.swapId}
      pending={reclaim.pending}
      autoOpen={autoOpen}
      accessRequired={
        !openPoolIds.includes(swap.poolId) || (lacksPoolAccess(reclaim.error) && reclaiming === swap.swapId)
      }
      onReclaim={async () => {
        setReclaiming(swap.swapId);
        await reclaim.perform(swap);
        selected.reload();
        onReclaimed();
      }}
    />
  );

  return (
    <Card>
      <CardHeader title="Your swaps" titleId={swapActivityTitle} />

      {requestId ? (
        <CardContent className="border-b border-border bg-muted/30 p-5">
          <p className="mb-3 text-sm font-medium">Selected request</p>
          <AsyncSection result={{ ...selected, data: selectedRequest }} label="Loading selected request" rows={2}>
            {(swap) => (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="min-w-0 space-y-1 text-sm">
                  <p className="font-medium">{swap.poolName}</p>
                  <Mono>{swap.swapId}</Mono>
                  <StatusBadge tone={swapStatusTones[swap.status]} label={swapStatusLabels[swap.status]} />
                </div>
                {detail(swap, true)}
              </div>
            )}
          </AsyncSection>
        </CardContent>
      ) : null}

      {recovering ? (
        <CardContent className="p-5">
          <Banner variant="warning" title="Sent, not reported yet" size="compact" dismissible={false}>
            <Mono>{recovering}</Mono>
          </Banner>
        </CardContent>
      ) : null}

      {reclaim.error ? (
        <CardContent className="p-5">
          <Banner variant="error" size="compact" dismissible={false}>
            {walletMessage(reclaim.error)}
          </Banner>
        </CardContent>
      ) : null}

      <AsyncSection result={activity} label="Loading your requests" rows={3}>
        {({ items }) => {
          const rows = items.filter(
            (swap) =>
              !signatureLapsed(swap, now) &&
              !(swap.status === 'PREPARED' && closed.includes(swap.swapId)) &&
              swap.swapId !== selectedRequest?.swapId,
          );
          return rows.length === 0 ? (
            <EmptyState title={selectedRequest ? 'No other swaps on this page' : 'No swaps yet'} />
          ) : (
            <DataTable
              aria-labelledby={swapActivityTitle}
              columns={[
                { id: 'pool', header: 'Pool', cell: (swap) => swap.poolName },
                {
                  ...NUMERIC,
                  id: 'input',
                  header: 'Input',
                  cell: (swap) =>
                    `${formatExact(swap.amountIn, decimalsOf(balances, swap.inputInstrument))} ${instrumentLabel(balances, swap.inputInstrument)}`,
                },
                {
                  ...NUMERIC,
                  id: 'output',
                  header: 'Output',
                  cell: (swap) => <SwapOutput swap={swap} balances={balances} />,
                },
                {
                  id: 'status',
                  header: 'Status',
                  cell: (swap) => (
                    <StatusBadge
                      tone={swapStatusTones[swap.status]}
                      dot={swap.status === 'SETTLING'}
                      label={swapStatusLabels[swap.status]}
                    />
                  ),
                },
                {
                  id: 'settles-by',
                  header: 'Settles by',
                  cell: (swap) => formatDateTime(swap.settlementDeadline),
                },
                {
                  id: 'detail',
                  header: <span className="sr-only">Detail</span>,
                  cell: (swap) => detail(swap),
                },
              ]}
              rows={rows}
              getRowKey={(swap) => swap.swapId}
              className="border-0"
            />
          );
        }}
      </AsyncSection>

      {olderCursor || canShowNewer ? (
        <CardContent className="p-5">
          <div className="flex items-center gap-3">
            <Button size="sm" variant="secondary" disabled={!canShowNewer} onClick={onShowNewer}>
              Newer
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={olderCursor === undefined}
              onClick={() => olderCursor && onShowOlder(olderCursor)}
            >
              Older
            </Button>
          </div>
        </CardContent>
      ) : null}
    </Card>
  );
}

/**
 * What the request bought, or what it still guarantees.
 *
 * Nothing has been paid while `amountOut` is null. What the request binds is a
 * floor, and saying so keeps a signed minimum from reading as a receipt.
 */
function SwapOutput({ swap, balances }: { swap: Swap; balances: readonly TokenBalance[] }) {
  const symbol = instrumentLabel(balances, swap.outputInstrument);
  const decimals = decimalsOf(balances, swap.outputInstrument);
  if (swap.amountOut === null) {
    return (
      <span className="text-muted-foreground">
        minimum {formatExact(swap.minOut, decimals)} {symbol}
      </span>
    );
  }
  return (
    <>
      {formatExact(swap.amountOut, decimals)} {symbol}
    </>
  );
}

function SwapDetail({
  swap,
  balances,
  busy,
  pending,
  accessRequired,
  onReclaim,
  autoOpen = false,
}: {
  swap: Swap;
  balances: readonly TokenBalance[];
  busy: boolean;
  pending: boolean;
  accessRequired: boolean;
  onReclaim: () => void;
  autoOpen?: boolean;
}) {
  const reasonId = useId();
  const amount = (value: string, instrument: Swap['inputInstrument']) =>
    `${formatExact(value, decimalsOf(balances, instrument))} ${instrumentLabel(balances, instrument)}`;
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {swap.canWithdraw ? (
        <WalletAction
          size="sm"
          variant="secondary"
          aria-label={`Connect wallet to reclaim the swap in ${swap.poolName}`}
          disabled={pending}
        >
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            disabled={pending || accessRequired}
            aria-describedby={accessRequired ? reasonId : undefined}
            onClick={onReclaim}
          >
            Reclaim
          </Button>
        </WalletAction>
      ) : null}
      <DetailDialog
        defaultOpen={autoOpen}
        title={`${swap.poolName} swap ${shortContract(swap.swapId)}`}
        label={`Details for swap ${shortContract(swap.swapId)}`}
      >
        <DataList
          items={[
            { label: 'Status', value: swapStatusLabels[swap.status] },
            {
              label: 'Amount in',
              value: amount(swap.amountIn, swap.inputInstrument),
            },
            {
              label: 'Minimum out',
              value: amount(swap.minOut, swap.outputInstrument),
            },
            {
              label: 'Paid out',
              value: swap.amountOut === null ? 'Not settled yet' : amount(swap.amountOut, swap.outputInstrument),
            },
            {
              label: 'Expected out, not binding',
              value: amount(swap.expectedOut, swap.outputInstrument),
            },
            { label: 'Request', value: <Mono>{swap.swapId}</Mono> },
            {
              label: 'Arrival',
              value: swap.arrivalSequence === null ? 'Not queued yet' : `#${swap.arrivalSequence}`,
            },
            {
              // The venue keeps these identifiers after a settlement consumes
              // the contracts they name, so they are a record of what the
              // request created, not of what is locked now.
              label: 'Allocation references',
              value: swap.allocationCids.length === 0 ? 'None recorded' : <References ids={swap.allocationCids} />,
            },
            {
              label: 'Ledger update',
              value: swap.updateId ? <Mono>{swap.updateId}</Mono> : 'Not confirmed yet',
            },
            ...(swap.error
              ? [
                  {
                    label: 'Reported problem',
                    value: `${swap.errorCode ?? ''} ${swap.error}`.trim(),
                  },
                ]
              : []),
          ]}
        />
      </DetailDialog>
      {swap.canWithdraw && accessRequired ? (
        <span id={reasonId} className="basis-full text-right text-muted-foreground text-xs">
          Pool access is required.
        </span>
      ) : null}
    </div>
  );
}
