import type { DexClient, PoolSummary, WithdrawalRequest } from '@canton-dex/client';
import { WithdrawalRequestListQuery } from '@canton-dex/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  DataTable,
  Input,
  Label,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatTolerance, truncateMiddle, unsignedRequestLabel } from './helpers';
import { useWithdrawalRequestPages } from './useWithdrawalRequestPages';

const formatShortId = (id: string) => truncateMiddle(id, { headLength: 10, tailLength: 6 });

/** The withdrawal requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorWithdrawalRequests({ client }: { client: DexClient }) {
  const titleId = useId();
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  const { results, search, pending, failure, loadPage } = useWithdrawalRequestPages(client);
  const poolsById = new Map(results?.pools.map((pool) => [pool.poolId, pool]));
  const formatPool = (poolId: string, pool: PoolSummary | undefined) => pool?.name ?? formatShortId(poolId);

  return (
    <Card className="min-w-0 overflow-hidden rounded-3xl">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-4 border-b px-5 py-5 sm:px-6">
        <div>
          <h1 id={titleId} className="text-[1.0625rem] leading-tight font-semibold tracking-[-0.02em]">
            Withdrawal requests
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
            aria-label="Withdrawal requests"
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
              maxLength={WithdrawalRequestListQuery.properties.search.maxLength}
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
            title="Could not load withdrawal requests"
            onRetry={() => void loadPage(search, failure.retryCursor)}
          />
        </CardContent>
      )}
      {pending && !results && <CardContent role="status">Loading withdrawal requests…</CardContent>}
      {results && (
        <DataTable<WithdrawalRequest>
          aria-labelledby={titleId}
          rows={results.items}
          getRowKey={(request) => request.requestId}
          className="border-0"
          emptyState={
            <p className="text-muted-foreground px-5 py-4 text-xs">
              {search ? 'No matching requests.' : 'No withdrawal requests yet.'}
            </p>
          }
          columns={[
            {
              id: 'request',
              header: 'Request',
              cell: ({ requestId, traderAccountId }) => (
                <span className="flex flex-col font-mono text-xs">
                  <span title={requestId}>{formatShortId(requestId)}</span>
                  <span className="text-muted-foreground" title={traderAccountId}>
                    {truncateMiddle(traderAccountId, { headLength: 18, tailLength: 8 })}
                  </span>
                </span>
              ),
            },
            { id: 'pool', header: 'Pool', cell: ({ poolId }) => formatPool(poolId, poolsById.get(poolId)) },
            {
              id: 'lp-in',
              header: 'LP in',
              align: 'end',
              cellClassName: 'tabular-nums whitespace-nowrap',
              cell: ({ lpAmount }) => `${lpAmount} LP`,
            },
            {
              id: 'tolerance',
              header: 'Tolerance',
              align: 'end',
              cellClassName: 'tabular-nums',
              cell: ({ toleranceBps }) => formatTolerance(toleranceBps),
            },
            { id: 'status', header: 'Status', cell: () => <Badge tone="neutral" label={unsignedRequestLabel} /> },
            {
              id: 'created',
              header: 'Created',
              cellClassName: 'tabular-nums whitespace-nowrap text-xs',
              cell: ({ createdAt }) => <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>,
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
