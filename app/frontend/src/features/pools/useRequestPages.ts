import {
  DexClientError,
  type LiquidityRequestListQuery,
  type PoolSummary,
  type RequestOptions,
} from '@canton-dex/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toError } from '../../app/helpers';

/** A page of requests, newest first. An operator's page also lists the delegated pools. */
interface RequestPage {
  items: { poolId: string }[];
  nextCursor: string | null;
  pools?: PoolSummary[];
}

interface RequestPages<P extends RequestPage> {
  search: string;
  results: P | undefined;
  pending: boolean;
  failure: { error: Error; retryCursor: string | null } | undefined;
}

function appendPage<P extends RequestPage>(previous: P, page: P): P {
  const delegatedPoolIds = page.pools && new Set(page.pools.map(({ poolId }) => poolId));
  const retained = previous.items.filter(({ poolId }) => !delegatedPoolIds || delegatedPoolIds.has(poolId));
  return { ...page, items: [...retained, ...page.items] };
}

/**
 * Reads requests a page at a time, keeping loaded pages across a failed read. `loadMore` reads the page after the
 * loaded ones and `retry` the page whose read failed. Pass a `listPage` that stays the same
 * across renders, such as a method of the client.
 */
export function useRequestPages<P extends RequestPage>(
  listPage: (query: LiquidityRequestListQuery & RequestOptions) => Promise<P>,
) {
  const [pages, setPages] = useState<RequestPages<P>>({
    search: '',
    results: undefined,
    pending: true,
    failure: undefined,
  });
  const inFlight = useRef<AbortController | null>(null);

  const loadPage = useCallback(
    async (search: string, cursor: string | null = null) => {
      if (inFlight.current) return;
      const controller = new AbortController();
      inFlight.current = controller;
      setPages((previous) => ({
        search,
        results: search === previous.search ? previous.results : undefined,
        pending: true,
        failure: undefined,
      }));

      try {
        const page = await listPage({
          ...(search && { search }),
          ...(cursor && { cursor }),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setPages(({ results }) => ({
          search,
          results: cursor !== null && results ? appendPage(results, page) : page,
          pending: false,
          failure: undefined,
        }));
      } catch (cause) {
        if (controller.signal.aborted) return;
        const error = toError(cause);
        const discardResults =
          error instanceof DexClientError &&
          (error.kind === 'authentication' ||
            error.status === 401 ||
            error.status === 403 ||
            (cursor !== null && error.status === 400));
        setPages(({ results }) => ({
          search,
          results: discardResults ? undefined : results,
          pending: false,
          failure: { error, retryCursor: discardResults ? null : cursor },
        }));
      } finally {
        if (inFlight.current === controller) inFlight.current = null;
      }
    },
    [listPage],
  );

  useEffect(() => {
    void loadPage('');
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [loadPage]);

  const { search, results, failure } = pages;
  const refresh = useCallback(() => loadPage(search), [loadPage, search]);
  return {
    ...pages,
    searchFor: (text: string) => loadPage(text.trim()),
    refresh,
    loadMore: () => loadPage(search, results?.nextCursor ?? null),
    retry: () => loadPage(search, failure?.retryCursor ?? null),
  };
}
