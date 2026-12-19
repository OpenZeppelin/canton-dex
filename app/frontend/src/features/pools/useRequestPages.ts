import {
  DexClientError,
  type LiquidityRequestListQuery,
  type PoolSummary,
  type RequestOptions,
} from '@canton-dex/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toError } from '../../app/helpers';
import { isAccessRefused } from './helpers';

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
 * loaded ones, `retry` the page whose read failed and `rereadLoaded` the loaded pages again. `getRowKey` names a row
 * across reads. Pass a `listPage` that stays the same across renders, such as a method of the client; `rereadLoaded`
 * changes whenever `listPage` or `getRowKey` does.
 */
export function useRequestPages<P extends RequestPage>(
  listPage: (query: LiquidityRequestListQuery & RequestOptions) => Promise<P>,
  getRowKey: (row: P['items'][number]) => string,
) {
  const [pages, setPages] = useState<RequestPages<P>>({
    search: '',
    results: undefined,
    pending: true,
    failure: undefined,
  });
  const inFlight = useRef<AbortController | null>(null);
  const rereading = useRef<AbortController | null>(null);

  const loadPage = useCallback(
    async (search: string, cursor: string | null = null) => {
      if (inFlight.current) return;
      rereading.current?.abort();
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
          isAccessRefused(error) || (error instanceof DexClientError && cursor !== null && error.status === 400);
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
      rereading.current?.abort();
    };
  }, [loadPage]);

  const { search, results, failure } = pages;
  const refresh = useCallback(() => loadPage(search), [loadPage, search]);
  const hasResults = results !== undefined;
  const lastLoaded = results?.items.at(-1);
  const lastLoadedKey = lastLoaded && getRowKey(lastLoaded);
  /**
   * Reads the loaded rows again under the current search without showing a pending read, through the last loaded row so
   * that rows added at the top do not push it behind Load more. It yields to any other read. A failed read keeps the
   * list, unless the venue refused the session or access.
   */
  const rereadLoaded = useCallback(async () => {
    if (inFlight.current || rereading.current || !hasResults) return;
    const controller = new AbortController();
    rereading.current = controller;
    const query = { ...(search && { search }), signal: controller.signal };
    const includesLastLoaded = ({ items }: P) =>
      lastLoadedKey === undefined || items.some((row) => getRowKey(row) === lastLoadedKey);
    try {
      let reread = await listPage(query);
      while (!includesLastLoaded(reread) && reread.nextCursor !== null)
        reread = appendPage(reread, await listPage({ ...query, cursor: reread.nextCursor }));
      if (!controller.signal.aborted) setPages((previous) => ({ ...previous, results: reread, failure: undefined }));
    } catch (cause) {
      if (!controller.signal.aborted && isAccessRefused(cause))
        setPages({ search, results: undefined, pending: false, failure: { error: toError(cause), retryCursor: null } });
    } finally {
      if (rereading.current === controller) rereading.current = null;
    }
  }, [listPage, getRowKey, search, hasResults, lastLoadedKey]);
  return {
    ...pages,
    searchFor: (text: string) => loadPage(text.trim()),
    refresh,
    rereadLoaded,
    loadMore: () => loadPage(search, results?.nextCursor ?? null),
    retry: () => loadPage(search, failure?.retryCursor ?? null),
  };
}
