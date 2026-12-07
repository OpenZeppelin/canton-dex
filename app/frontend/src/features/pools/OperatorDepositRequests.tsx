import type { DepositRequest, DexClient, PoolSummary } from '@canton-dex/client';
import { DepositRequestListQuery } from '@canton-dex/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { ErrorBanner } from '../../app/async';
import { truncateMiddle, unsignedRequestLabel } from './helpers';
import { useDepositRequestPages } from './useDepositRequestPages';

const formatShortId = (id: string) => truncateMiddle(id, { headLength: 8, tailLength: 4 });

function RequestCell({ request }: { request: DepositRequest }) {
  return (
    <span className="flex flex-col font-mono text-xs whitespace-nowrap">
      <span title={request.requestId}>{formatShortId(request.requestId)}</span>
      <span className="text-muted-foreground" title={request.traderAccountId}>
        {formatShortId(request.traderAccountId)}
      </span>
    </span>
  );
}

function formatRequestedAmounts({ baseAmount, quoteAmount }: DepositRequest, pool: PoolSummary | undefined) {
  return `${baseAmount} ${pool?.baseSymbol ?? 'base'} + ${quoteAmount} ${pool?.quoteSymbol ?? 'quote'}`;
}

function DepositRequestBadge({ request }: { request: DepositRequest }) {
  const labels = { unsigned: unsignedRequestLabel, pending: 'Unconfirmed', confirmed: 'Lock confirmed' };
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

export function OperatorDepositRequests({ client }: { client: DexClient }) {
  const titleId = useId();
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  const { results, search, pending, failure, loadPage } = useDepositRequestPages(client);
  const poolsById = new Map(results?.pools.map((pool) => [pool.poolId, pool]));

  return (
    <Card className="min-w-0 overflow-hidden rounded-3xl">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-4 border-b px-5 py-5 sm:px-6">
        <div>
          <h1 id={titleId} className="text-[1.0625rem] leading-tight font-semibold tracking-[-0.02em]">
            Deposit requests
          </h1>
          {results && (
            <CardDescription className="mt-0.5 text-xs" aria-live="polite" aria-atomic="true">
              {String(results.items.length)} {results.items.length === 1 ? 'request' : 'requests'} loaded
            </CardDescription>
          )}
        </div>
        <div className="flex w-full flex-wrap gap-2 sm:w-auto">
          <form
            role="search"
            aria-label="Deposit requests"
            className="flex min-w-0 flex-1 gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void loadPage(searchInput.trim());
            }}
          >
            <Label className="sr-only" htmlFor={searchId}>
              Search requests
            </Label>
            <Input
              id={searchId}
              type="search"
              placeholder="Search requests"
              className="h-9 w-full min-w-0 text-sm sm:w-56"
              maxLength={DepositRequestListQuery.properties.search.maxLength}
              value={searchInput}
              onChange={(event) => {
                setSearchInput(event.target.value);
              }}
            />
            <Button type="submit" variant="secondary" disabled={pending}>
              Search
            </Button>
          </form>
          <Button type="button" variant="outline" disabled={pending} onClick={() => void loadPage(search)}>
            Refresh
          </Button>
        </div>
      </CardHeader>
      {failure && (
        <CardContent>
          <ErrorBanner
            error={failure.error}
            title="Could not load deposit requests"
            onRetry={() => void loadPage(search, failure.retryCursor)}
          />
        </CardContent>
      )}
      {pending && !results && <CardContent role="status">Loading deposit requests…</CardContent>}
      {results && (
        <DataTable
          aria-labelledby={titleId}
          rows={results.items}
          getRowKey={(request) => request.requestId}
          className="border-0"
          tableClassName="max-sm:[&_td]:px-2.5 max-sm:[&_th]:px-2.5"
          emptyState={
            <p className="text-muted-foreground px-5 py-4 text-xs">
              {search ? 'No matching requests.' : 'No deposit requests yet.'}
            </p>
          }
          columns={[
            { id: 'request', header: 'Request', cell: (request) => <RequestCell request={request} /> },
            { id: 'status', header: 'Request status', cell: (request) => <DepositRequestBadge request={request} /> },
            {
              id: 'settlement',
              header: 'Settlement',
              cellClassName: 'text-muted-foreground whitespace-nowrap text-xs',
              cell: (request) => getSettlementState(request).label,
            },
            {
              id: 'pool',
              header: 'Pool',
              cellClassName: 'whitespace-nowrap',
              cell: ({ poolId }) => poolsById.get(poolId)?.name ?? formatShortId(poolId),
            },
            {
              id: 'requested-amounts',
              header: 'Requested amounts',
              align: 'end',
              cellClassName: 'tabular-nums whitespace-nowrap',
              cell: (request) => formatRequestedAmounts(request, poolsById.get(request.poolId)),
            },
            {
              id: 'actions',
              header: <span className="sr-only">Actions</span>,
              align: 'end',
              cell: (request) => <RequestDetails request={request} pool={poolsById.get(request.poolId)} />,
            },
          ]}
        />
      )}
      {results?.nextCursor && (
        <CardContent className="flex justify-center border-t px-5 py-3">
          <Button
            type="button"
            variant="secondary"
            disabled={pending}
            onClick={() => void loadPage(search, results.nextCursor)}
          >
            Load more
          </Button>
        </CardContent>
      )}
    </Card>
  );
}
