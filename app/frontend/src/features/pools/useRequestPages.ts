import {
  DexClientError,
  type LiquidityRequestListQuery,
  type LiquidityRequestPage,
  type LiquidityRequestSummary,
  type RequestOptions,
} from '@canton-dex/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toError } from '../../app/helpers';

interface RequestPages<T extends LiquidityRequestSummary> {
  search: string;
  results: LiquidityRequestPage<T> | undefined;
  pending: boolean;
  failure: { error: Error; retryCursor: string | null } | undefined;
}

function appendPage<T extends LiquidityRequestSummary>(
  previous: LiquidityRequestPage<T>,
  page: LiquidityRequestPage<T>,
): LiquidityRequestPage<T> {
  const delegatedPoolIds = new Set(page.pools.map(({ poolId }) => poolId));
  const retained = previous.items.filter(({ poolId }) => delegatedPoolIds.has(poolId));
  return { ...page, items: [...retained, ...page.items] };
}

/**
 * Reads the operator's requests a page at a time, keeping loaded pages across a failed read. Pass a `listPage` that
 * stays the same across renders, such as a method of the client.
 */
export function useRequestPages<T extends LiquidityRequestSummary>(
  listPage: (query: LiquidityRequestListQuery & RequestOptions) => Promise<LiquidityRequestPage<T>>,
) {
  const [pages, setPages] = useState<RequestPages<T>>({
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

  return { ...pages, loadPage };
}
