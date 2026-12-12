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
import { formatShortId, getLiquidityRequestIdentity } from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';

function formatRequestedAmounts({ baseAmount, quoteAmount }: DepositRequest, pool: PoolSummary | undefined) {
  return `${baseAmount} ${pool?.baseSymbol ?? 'base'} + ${quoteAmount} ${pool?.quoteSymbol ?? 'quote'}`;
}

function DepositRequestBadge({ request }: { request: DepositRequest }) {
  const labels = { pending: 'Unconfirmed', confirmed: 'Lock confirmed' };
  return <Badge tone="neutral" label={labels[request.status]} />;
}

/** The venue API reports no settlement result. Settlement starts only after Canton confirms the lock. */
function getSettlementState({ status }: DepositRequest) {
  return status === 'confirmed'
    ? { label: 'Not reported', note: 'The funds lock was confirmed. The venue does not report the settlement result.' }
    : { label: 'Not started', note: 'Settlement starts only after Canton confirms the lock.' };
}

function RequestDetails({ request, pool }: { request: DepositRequest; pool: PoolSummary | undefined }) {
  const requestLabel = formatShortId(request.requestId);
  const settlement = getSettlementState(request);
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
                Created <time dateTime={request.createdAt}>{new Date(request.createdAt).toLocaleString()}</time>
              </span>
            </div>
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-5 gap-y-2.5 text-sm">
          {[
            ['Requested amounts', formatRequestedAmounts(request, pool)],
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
        <section className="flex flex-col gap-1 border-t pt-4 text-sm">
          <h3 className="font-semibold">Settlement result</h3>
          <p>{settlement.label}</p>
          <p className="text-muted-foreground text-xs">{settlement.note}</p>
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
          cell: (request) => getSettlementState(request).label,
        },
        {
          id: 'requested-amounts',
          header: 'Requested amounts',
          align: 'end',
          cellClassName: 'tabular-nums whitespace-nowrap',
          cell: (request) => formatRequestedAmounts(request, findPool(request.poolId)),
        },
      ]}
      renderActions={(request, pool) => <RequestDetails request={request} pool={pool} />}
    />
  );
}
