import type { LiquidityRequestSummary, PoolSummary, RequestOptions } from '@canton-dex/client';
import { LiquidityRequestListQuery } from '@canton-dex/shared';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  DataTable,
  Input,
  Label,
  type DataTableColumn,
} from '@openzeppelin/ui-components';
import { useId, useState, type ReactNode } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatShortId, truncateMiddle, type RequestIdentity } from './helpers';
import { useRequestPages } from './useRequestPages';

/**
 * The requests of the operator's delegated pools, newest first, with search and paging. Every table shows the
 * request, its pool and when it was created; `columns` adds the kind's own between the pool and the creation time,
 * and `renderActions` a last column. `getRequestIdentity` gives the row key, reference and trader of a request.
 */
export function OperatorRequestTable<T extends Pick<LiquidityRequestSummary, 'poolId' | 'createdAt'>>({
  title,
  listPage,
  getRequestIdentity,
  columns,
  renderActions,
}: {
  title: string;
  listPage: (
    query: LiquidityRequestListQuery & RequestOptions,
  ) => Promise<{ items: T[]; nextCursor: string | null; pools: PoolSummary[] }>;
  getRequestIdentity: (request: T) => RequestIdentity;
  columns: (findPool: (poolId: string) => PoolSummary | undefined) => DataTableColumn<T>[];
  renderActions?: (request: T, pool: PoolSummary | undefined) => ReactNode;
}) {
  const titleId = useId();
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  const { results, search, pending, failure, loadPage } = useRequestPages(listPage);
  const poolsById = new Map(results?.pools.map((pool) => [pool.poolId, pool]));
  const findPool = (poolId: string) => poolsById.get(poolId);
  const subject = title.toLowerCase();

  return (
    <Card className="min-w-0 overflow-hidden rounded-3xl">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-4 border-b px-5 py-5 sm:px-6">
        <div>
          <h1 id={titleId} className="text-[1.0625rem] leading-tight font-semibold tracking-[-0.02em]">
            {title}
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
            aria-label={title}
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
              maxLength={LiquidityRequestListQuery.properties.search.maxLength}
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
            title={`Could not load ${subject}`}
            onRetry={() => void loadPage(search, failure.retryCursor)}
          />
        </CardContent>
      )}
      {pending && !results && <CardContent role="status">Loading {subject}…</CardContent>}
      {results && (
        <DataTable<T>
          aria-labelledby={titleId}
          rows={results.items}
          getRowKey={(request) => getRequestIdentity(request).key}
          className="border-0"
          emptyState={
            <p className="text-muted-foreground px-5 py-4 text-xs">
              {search ? 'No matching requests.' : `No ${subject} yet.`}
            </p>
          }
          columns={[
            {
              id: 'request',
              header: 'Request',
              cell: (request) => {
                const { reference, trader } = getRequestIdentity(request);
                return (
                  <span className="flex flex-col font-mono text-xs">
                    <span title={reference}>{formatShortId(reference)}</span>
                    <span className="text-muted-foreground" title={trader}>
                      {truncateMiddle(trader, { headLength: 18, tailLength: 8 })}
                    </span>
                  </span>
                );
              },
            },
            { id: 'pool', header: 'Pool', cell: ({ poolId }) => findPool(poolId)?.name ?? formatShortId(poolId) },
            ...columns(findPool),
            {
              id: 'created',
              header: 'Created',
              cellClassName: 'tabular-nums whitespace-nowrap text-xs',
              cell: ({ createdAt }) => <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>,
            },
            ...(renderActions
              ? [
                  {
                    id: 'actions',
                    header: <span className="sr-only">Actions</span>,
                    align: 'end' as const,
                    cell: (request: T) => renderActions(request, findPool(request.poolId)),
                  },
                ]
              : []),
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
