import { useCallback, useEffect, useRef, useState } from 'react';

const POLL_MS = 60_000;

export interface AsyncResult<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  reload: () => void;
}

export interface ActionResult<A extends unknown[], T> {
  perform: (...args: A) => Promise<T | undefined>;
  pending: boolean;
  error: Error | undefined;
  clearError: () => void;
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

const isVisible = () => document.visibilityState !== 'hidden';

/**
 * Reads data for the current deps and aborts stale reads.
 * `pollWhile` reads again every minute while it returns true for the shown data.
 * A hidden tab stops reading; the tab reads again when it shows.
 */
export function useAsync<T>(
  run: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  { pollWhile, enabled = true }: { pollWhile?: (data: T) => boolean; enabled?: boolean } = {},
): AsyncResult<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<Error>();
  const [loading, setLoading] = useState(enabled);
  const [nonce, setNonce] = useState(0);
  const latest = useRef({ run, pollWhile });
  latest.current = { run, pollWhile };
  const shown = useRef(data);
  shown.current = data;

  const reload = useCallback(() => { setNonce((value) => value + 1); }, []);

  // Clear the previous result when the request's dependencies change.
  useEffect(() => {
    shown.current = undefined;
    setData(undefined);
    setError(undefined);
  }, [...deps, enabled]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: AbortController | undefined;
    let result = shown.current;

    const polls = () => result !== undefined && (latest.current.pollWhile?.(result) ?? false);
    const schedule = () => {
      if (!polls()) return;
      timer = setTimeout(() => {
        if (polls()) void load(false);
      }, POLL_MS);
    };

    const load = async (spinner: boolean) => {
      if (current) return;
      if (!isVisible()) {
        if (spinner) setLoading(false);
        return;
      }
      const controller = new AbortController();
      current = controller;
      if (spinner) setLoading(true);
      try {
        const next = await latest.current.run(controller.signal);
        if (controller.signal.aborted) return;
        result = next;
        setData(next);
        setError(undefined);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(toError(cause));
      }
      // An aborted request returns above, so this request still owns the effect.
      current = undefined;
      if (spinner) setLoading(false);
      // A failed poll keeps the shown data and tries again.
      schedule();
    };

    const onVisibility = () => {
      clearTimeout(timer);
      if (isVisible()) {
        void load(false);
      } else {
        current?.abort();
        current = undefined;
        setLoading(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    void load(true);
    return () => {
      current?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [...deps, nonce, enabled]);

  return { data, error, loading, reload };
}

/** Returns a function that tells whether the component is still mounted. */
export function useLive(): () => boolean {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return useCallback(() => live.current, []);
}

/** Runs one action at a time; a call while another runs returns undefined. */
export function useAction<A extends unknown[], T>(run: (...args: A) => Promise<T>): ActionResult<A, T> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const inFlight = useRef(false);
  const latest = useRef(run);
  latest.current = run;

  const perform = useCallback(async (...args: A) => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      return await latest.current(...args);
    } catch (cause) {
      setError(toError(cause));
      return undefined;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }, []);

  return { perform, pending, error, clearError: useCallback(() => { setError(undefined); }, []) };
}
