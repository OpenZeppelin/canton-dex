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
import { formatShortId, unsignedRequestLabel } from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';

function formatAmountIn({ baseAmount, quoteAmount }: DepositRequest, pool: PoolSummary | undefined) {
  return `${baseAmount} ${pool?.baseSymbol ?? 'base'} + ${quoteAmount} ${pool?.quoteSymbol ?? 'quote'}`;
}

function DepositRequestBadge({ request }: { request: DepositRequest }) {
  const labels = { unsigned: unsignedRequestLabel, pending: 'Unconfirmed', confirmed: 'Funds locked' };
  return <Badge tone="neutral" label={labels[request.status]} />;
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
              <time dateTime={request.createdAt}>{new Date(request.createdAt).toLocaleString()}</time>
            </div>
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-sm">
          {[
            ['Amount in', formatAmountIn(request, pool)],
            ['Request ID', request.requestId],
            ['Trader account', request.traderAccountId],
            ['Pool ID', request.poolId],
          ].map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-muted-foreground text-xs">{label}</dt>
              <dd className="font-mono wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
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
      columns={(findPool) => [
        {
          id: 'amount-in',
          header: 'Amount in',
          align: 'end',
          cellClassName: 'tabular-nums whitespace-nowrap',
          cell: (request) => formatAmountIn(request, findPool(request.poolId)),
        },
        { id: 'status', header: 'Status', cell: (request) => <DepositRequestBadge request={request} /> },
      ]}
      renderActions={(request, pool) => <RequestDetails request={request} pool={pool} />}
    />
  );
}
