import type { LiquidityRequestSummary, PoolSummary, RequestOptions } from '@canton-dex/client';
import { LiquidityRequestListQuery } from '@canton-dex/shared';
import { useId, type ComponentType } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatCount } from '../../app/helpers';
import { LocalTime } from '../../app/LocalTime';
import { formatCompactPartyId, type RequestIdentity } from './helpers';
import { LoadMoreButton, RefreshButton, RequestSearchForm } from './RequestListToolbar';
import type { RequestSettlementView } from './RequestSettlement';
import {
  createDateColumn,
  createLinesColumn,
  createPoolColumn,
  createSettlementColumn,
  RequestDataTable,
  RequestDetailsDialog,
  RequestTableCard,
} from './RequestTable';
import { useRequestPages } from './useRequestPages';

type ListedRequest = Pick<LiquidityRequestSummary, 'poolId' | 'createdAt'>;

/** The column of a request kind between the pool and the settlement: its header and the two lines of each cell. */
export interface RequestTermsColumn<T> {
  header: string;
  getLines: (request: T, pool: PoolSummary | undefined) => readonly [string, string];
}

/** What the details of one request show below its title, its settlement badge and its creation time. */
export interface RequestDetailsProps<T> {
  request: T;
  pool: PoolSummary | undefined;
  settlement: RequestSettlementView;
}

interface RequestReferenceProps<T> extends RequestDetailsProps<T> {
  identity: RequestIdentity;
  requestName: string;
  Details: ComponentType<RequestDetailsProps<T>>;
}

/** The shortened reference of a request, which opens its details, above its trader's shortened party. */
function RequestReference<T extends ListedRequest>({
  request,
  pool,
  identity,
  requestName,
  settlement,
  Details,
}: RequestReferenceProps<T>) {
  return (
    <span className="request-table-lines">
      <RequestDetailsDialog
        name={requestName}
        reference={identity.reference}
        settlement={settlement}
        caption={
          <>
            Created <LocalTime time={request.createdAt} />
          </>
        }
      >
        <Details request={request} pool={pool} settlement={settlement} />
      </RequestDetailsDialog>
      <span className="request-table-secondary" title={identity.trader}>
        {formatCompactPartyId(identity.trader)}
      </span>
    </span>
  );
}

/**
 * The requests of the operator's delegated pools, newest first, with search and paging, in one card as wide as the
 * operator tabs. Every kind shows the same columns: the request and its trader, the pool, the kind's `terms`, the
 * settlement and the creation time. `getRequestIdentity` gives the row key, reference and trader of a request. A click
 * on a row or its reference opens the request's `Details`.
 */
export function OperatorRequestTable<T extends ListedRequest>({
  title,
  requestName,
  listPage,
  getRequestIdentity,
  terms,
  getSettlement,
  Details,
}: {
  /** Names the list, such as `Deposit requests`. */
  title: string;
  /** Names one request in its details, such as `Deposit request`. */
  requestName: string;
  listPage: (
    query: LiquidityRequestListQuery & RequestOptions,
  ) => Promise<{ items: T[]; nextCursor: string | null; pools: PoolSummary[] }>;
  getRequestIdentity: (request: T) => RequestIdentity;
  terms: RequestTermsColumn<T>;
  getSettlement: (request: T, pool: PoolSummary | undefined) => RequestSettlementView;
  Details: ComponentType<RequestDetailsProps<T>>;
}) {
  const titleId = useId();
  const pages = useRequestPages(listPage, (request) => getRequestIdentity(request).key);
  const { results, search, pending, failure } = pages;
  const poolsById = new Map(results?.pools.map((pool) => [pool.poolId, pool]));
  const findPool = (poolId: string) => poolsById.get(poolId);
  const subject = title.toLowerCase();

  return (
    <section className="venue-workspace operator-requests">
      <h1 id={titleId} className="sr-only">
        {title}
      </h1>
      <RequestTableCard
        search={
          <RequestSearchForm
            onSearch={(text) => void pages.searchFor(text)}
            pending={pending}
            label={title}
            searchLabel="Search requests"
            placeholder="Search requests"
            maxLength={LiquidityRequestListQuery.properties.search.maxLength}
          />
        }
        count={results && `${formatCount(results.items.length, 'request')} loaded`}
        refresh={<RefreshButton onRefresh={() => void pages.refresh()} pending={pending} />}
      >
        {failure && (
          <div className="request-table-notice">
            <ErrorBanner error={failure.error} title={`Could not load ${subject}`} onRetry={() => void pages.retry()} />
          </div>
        )}
        {pending && !results && (
          <p role="status" className="request-table-notice">
            Loading {subject}…
          </p>
        )}
        {results && (
          <RequestDataTable<T>
            name={{ 'aria-labelledby': titleId }}
            rows={results.items}
            getRowKey={(request) => getRequestIdentity(request).key}
            empty={search ? 'No matching requests.' : `No ${subject} yet.`}
            columns={[
              {
                id: 'request',
                header: 'Request',
                headerClassName: 'request-table-col-request',
                cell: (request) => {
                  const pool = findPool(request.poolId);
                  return (
                    <RequestReference
                      request={request}
                      pool={pool}
                      identity={getRequestIdentity(request)}
                      requestName={requestName}
                      settlement={getSettlement(request, pool)}
                      Details={Details}
                    />
                  );
                },
              },
              createPoolColumn<T>(findPool),
              createLinesColumn<T>('terms', terms.header, (request) =>
                terms.getLines(request, findPool(request.poolId)),
              ),
              createSettlementColumn<T>('Settlement', (request) => getSettlement(request, findPool(request.poolId))),
              createDateColumn<T>('created', 'Created', ({ createdAt }) => createdAt),
            ]}
          />
        )}
        {results?.nextCursor && (
          <div className="request-table-footer">
            <LoadMoreButton onLoadMore={() => void pages.loadMore()} pending={pending} />
          </div>
        )}
      </RequestTableCard>
    </section>
  );
}
