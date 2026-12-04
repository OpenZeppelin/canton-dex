import { Banner, Button } from '@openzeppelin/ui-components';
import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';

const POLL_MS = 60_000;

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/**
 * Reads data on mount and on `reload`, aborting a read that is no longer wanted. `data` stays
 * undefined until the first read succeeds. `pollWhile` reads again every minute while it returns
 * true for the shown data. A hidden tab stops reading and reads again when it shows.
 */
export function useAsync<T>(
  load: (signal: AbortSignal) => Promise<T>,
  { pollWhile, enabled = true }: { pollWhile?: (data: T) => boolean; enabled?: boolean } = {},
) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [reloads, setReloads] = useState(0);
  const latest = useRef({ load, pollWhile, data });
  latest.current = { load, pollWhile, data };

  useEffect(() => {
    if (!enabled) return;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | undefined;
    let shown = latest.current.data;
    const shouldPoll = () => shown !== undefined && (latest.current.pollWhile?.(shown) ?? false);

    const loadLatest = async () => {
      if (inFlight || document.visibilityState === 'hidden') return;
      const controller = (inFlight = new AbortController());
      try {
        const next = await latest.current.load(controller.signal);
        if (controller.signal.aborted) return;
        shown = next;
        setData(next);
        setError(undefined);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(toError(cause));
      }
      inFlight = undefined;
      // A failed poll keeps the shown data and tries again.
      if (shouldPoll())
        pollTimer = setTimeout(() => {
          if (shouldPoll()) void loadLatest();
        }, POLL_MS);
    };
    const onVisibilityChange = () => {
      clearTimeout(pollTimer);
      inFlight?.abort();
      inFlight = undefined;
      void loadLatest();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void loadLatest();
    return () => {
      inFlight?.abort();
      clearTimeout(pollTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [reloads, enabled]);

  return {
    data,
    error,
    reload: useCallback(() => {
      setReloads((count) => count + 1);
    }, []),
  };
}

/** Runs one call at a time, so a double click cannot submit twice: a call made while another runs returns undefined. */
export function useAction<A extends unknown[], T>(run: (...args: A) => Promise<T>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const inFlight = useRef(false);

  async function perform(...args: A): Promise<T | undefined> {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      return await run(...args);
    } catch (cause) {
      setError(toError(cause));
      return undefined;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return {
    perform,
    pending,
    error,
    clearError: () => {
      setError(undefined);
    },
  };
}

export function ErrorBanner({
  error,
  onRetry,
  ...banner
}: {
  error: Error | null | undefined;
  onRetry?: () => void;
} & Pick<ComponentProps<typeof Banner>, 'title' | 'size'>) {
  if (!error) return null;
  return (
    <Banner variant="error" dismissible={false} {...banner}>
      {error.message}{' '}
      {onRetry && (
        <Button variant="link" onClick={onRetry}>
          Try again
        </Button>
      )}
    </Banner>
  );
}
