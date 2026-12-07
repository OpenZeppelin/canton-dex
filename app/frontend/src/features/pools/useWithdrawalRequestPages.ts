import { DexClientError, type WithdrawalRequestPage, type DexClient } from '@canton-dex/client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toError } from '../../app/helpers';

interface RequestPages {
  search: string;
  results: WithdrawalRequestPage | undefined;
  pending: boolean;
  failure: { error: Error; retryCursor: string | null } | undefined;
}

function appendPage(previous: WithdrawalRequestPage, page: WithdrawalRequestPage): WithdrawalRequestPage {
  const delegatedPoolIds = new Set(page.pools.map(({ poolId }) => poolId));
  const retained = previous.items.filter(({ poolId }) => delegatedPoolIds.has(poolId));
  return { ...page, items: [...retained, ...page.items] };
}

/** Reads the operator's withdrawal requests a page at a time, keeping loaded pages across a failed read. */
export function useWithdrawalRequestPages(client: DexClient) {
  const [pages, setPages] = useState<RequestPages>({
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
        const page = await client.withdrawalRequests.listWithdrawalRequests({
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
    [client],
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
