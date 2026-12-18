import type { DepositRequest, DexClient, PoolSummary } from '@canton-dex/client';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@openzeppelin/ui-components';
import {
  cancelReasonMessages,
  formatDeferredRequestMessage,
  formatRequestResult,
  formatShortId,
  formatTokenAmounts,
  getLiquidityRequestIdentity,
} from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';
import { LocalTime } from '../../app/LocalTime';

function DepositRequestBadge({ request }: { request: DepositRequest }) {
  const labels = { pending: 'Unconfirmed', confirmed: 'Lock confirmed' };
  return <Badge tone="neutral" label={labels[request.status]} />;
}

/** What the settled deposit moved, why it did not settle, or what its settlement waits for. */
function formatRequestResultNote(request: DepositRequest, pool: PoolSummary | undefined) {
  if (request.status === 'pending') return 'Settlement starts only after Canton confirms the lock.';
  const { result } = request;
  if (result.outcome === 'queued') return 'The deposit waits for its settlement attempt.';
  if (result.outcome === 'deferred') return formatDeferredRequestMessage(result.retryAt);
  if (result.outcome === 'not-settled') return cancelReasonMessages[result.reason];
  const settledAt = new Date(result.settledAt).toLocaleString();
  return `Deposited ${formatTokenAmounts(result, pool)} for ${result.lpAmount} LP on ${settledAt}.`;
}

function RequestDetails({ request, pool }: { request: DepositRequest; pool: PoolSummary | undefined }) {
  const requestLabel = formatShortId(request.requestId);
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost" aria-label={`Details for request ${requestLabel}`}>
          Details
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Deposit request {requestLabel}</DialogTitle>
          <DialogDescription asChild>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <DepositRequestBadge request={request} />
              <span>
                Created <LocalTime time={request.createdAt} />
              </span>
            </div>
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-sm">
          {[
            ['Requested amounts', formatTokenAmounts(request, pool)],
            ['Request ID', request.requestId],
            ['Trader party', request.partyId],
            ['Trader account', request.traderAccountId],
            ['Pool ID', request.poolId],
          ].map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground text-xs">{label}</dt>
              <dd className="font-mono wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
        <section className="flex flex-col gap-1 border-t pt-4 text-sm">
          <h3 className="font-semibold">Settlement result</h3>
          <p>{formatRequestResult(request)}</p>
          <p className="text-muted-foreground text-xs">{formatRequestResultNote(request, pool)}</p>
        </section>
      </DialogContent>
    </Dialog>
  );
}

/** The deposit requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorDepositRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Deposit requests"
      listPage={client.depositRequests.listDepositRequests}
      getRequestIdentity={getLiquidityRequestIdentity}
      columns={(findPool) => [
        { id: 'status', header: 'Request status', cell: (request) => <DepositRequestBadge request={request} /> },
        {
          id: 'settlement',
          header: 'Settlement',
          cellClassName: 'text-muted-foreground whitespace-nowrap text-xs',
          cell: formatRequestResult,
        },
        {
          id: 'requested-amounts',
          header: 'Requested amounts',
          align: 'end',
          cellClassName: 'tabular-nums whitespace-nowrap',
          cell: (request) => formatTokenAmounts(request, findPool(request.poolId)),
        },
      ]}
      renderActions={(request, pool) => <RequestDetails request={request} pool={pool} />}
    />
  );
}
