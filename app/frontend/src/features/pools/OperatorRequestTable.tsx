import type { LiquidityRequestSummary, PoolSummary, RequestOptions } from '@canton-dex/client';
import { LiquidityRequestListQuery } from '@canton-dex/shared';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  DataTable,
  type DataTableColumn,
} from '@openzeppelin/ui-components';
import { useId, type ReactNode } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatCount } from '../../app/helpers';
import { LocalTime } from '../../app/LocalTime';
import { formatShortId, truncateMiddle, type RequestIdentity } from './helpers';
import { LoadMoreButton, RequestListToolbar } from './RequestListToolbar';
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
  const pages = useRequestPages(listPage, (request) => getRequestIdentity(request).key);
  const { results, search, pending, failure } = pages;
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
              {formatCount(results.items.length, 'request')} loaded
            </CardDescription>
          )}
        </div>
        <RequestListToolbar
          pages={pages}
          label={title}
          searchLabel="Search requests"
          placeholder="Search requests"
          maxLength={LiquidityRequestListQuery.properties.search.maxLength}
        />
      </CardHeader>
      {failure && (
        <CardContent>
          <ErrorBanner error={failure.error} title={`Could not load ${subject}`} onRetry={() => void pages.retry()} />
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
                    <span className="text-muted-foreground">
                      Trader <span title={trader}>{truncateMiddle(trader, { headLength: 18, tailLength: 8 })}</span>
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
              cell: ({ createdAt }) => <LocalTime time={createdAt} />,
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
          <LoadMoreButton pages={pages} />
        </CardContent>
      )}
    </Card>
  );
}
