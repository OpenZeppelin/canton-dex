import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorBanner, useAction, useAsync } from './async';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

describe('useAsync', () => {
  it('has no data and no error until the first read answers', async () => {
    const pending = createDeferred<string>();
    const { result } = renderHook(() => useAsync(() => pending.promise));
    expect(result.current).toMatchObject({ data: undefined, error: undefined });
    await act(async () => {
      pending.resolve('loaded');
      await pending.promise;
    });
    expect(result.current).toMatchObject({ data: 'loaded', error: undefined });
  });

  it('reports a failure, turns a thrown value into an error and clears it after a successful reload', async () => {
    const read = vi.fn<() => Promise<string>>().mockRejectedValueOnce('offline').mockResolvedValue('loaded');
    const { result } = renderHook(() => useAsync(read));
    await waitFor(() => {
      expect(result.current.error?.message).toBe('offline');
    });
    expect(result.current.data).toBeUndefined();
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(result.current).toMatchObject({ data: 'loaded', error: undefined });
    });
  });

  it('keeps the shown data when a later read fails', async () => {
    const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('first').mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useAsync(read));
    await waitFor(() => {
      expect(result.current.data).toBe('first');
    });
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(result.current.error?.message).toBe('offline');
    });
    expect(result.current.data).toBe('first');
  });

  it('aborts the read in progress on reload and ignores its late answer', async () => {
    const first = createDeferred<string>();
    const signals: AbortSignal[] = [];
    const read = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return signals.length === 1 ? first.promise : Promise.resolve('second');
    });
    const { result } = renderHook(() => useAsync(read));
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(result.current.data).toBe('second');
    });
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      first.resolve('stale');
      await first.promise;
    });
    expect(result.current.data).toBe('second');
  });

  it('aborts the read and ignores its failure when the screen closes', async () => {
    const pending = createDeferred<string>();
    let signal: AbortSignal | undefined;
    const { result, unmount } = renderHook(() =>
      useAsync((readSignal) => {
        signal = readSignal;
        return pending.promise;
      }),
    );
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      pending.reject(new Error('aborted'));
      await pending.promise.catch(() => undefined);
    });
    expect(result.current.error).toBeUndefined();
  });

  it('does not read while disabled and reads once enabled', async () => {
    const read = vi.fn(() => Promise.resolve('loaded'));
    const { result, rerender } = renderHook(({ enabled }) => useAsync(read, { enabled }), {
      initialProps: { enabled: false },
    });
    expect(read).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => {
      expect(result.current.data).toBe('loaded');
    });
    expect(read).toHaveBeenCalledOnce();
  });

  it('polls every minute while asked to, and stops when the data no longer needs it', async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('waiting')
      .mockResolvedValueOnce('waiting')
      .mockResolvedValue('done');
    const { result } = renderHook(() => useAsync(read, { pollWhile: (data) => data === 'waiting' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_000);
    });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current.data).toBe('done');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps polling after a failed poll', async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('waiting')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue('done');
    const { result } = renderHook(() => useAsync(read, { pollWhile: (data) => data === 'waiting' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current).toMatchObject({ data: 'waiting', error: { message: 'offline' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current).toMatchObject({ data: 'done', error: undefined });
  });

  it('does not poll without data, and stops polling when the screen closes', async () => {
    vi.useFakeTimers();
    const failing = vi.fn(() => Promise.reject(new Error('offline')));
    renderHook(() => useAsync(failing, { pollWhile: () => true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(failing).toHaveBeenCalledOnce();

    const read = vi.fn(() => Promise.resolve('waiting'));
    const { unmount } = renderHook(() => useAsync(read, { pollWhile: () => true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(read).toHaveBeenCalledOnce();
  });

  it('stops reading in a hidden tab and reads again when it shows', async () => {
    vi.useFakeTimers();
    const read = vi.fn(() => Promise.resolve('waiting'));
    renderHook(() => useAsync(read, { pollWhile: () => true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      setVisibility('hidden');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('uses the latest read function without reading again when it changes', async () => {
    const first = vi.fn(() => Promise.resolve('first'));
    const second = vi.fn(() => Promise.resolve('second'));
    const { result, rerender } = renderHook(({ read }) => useAsync(read), { initialProps: { read: first } });
    await waitFor(() => {
      expect(result.current.data).toBe('first');
    });
    rerender({ read: second });
    expect(second).not.toHaveBeenCalled();
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(result.current.data).toBe('second');
    });
  });
});

describe('useAction', () => {
  it('returns the result and is pending only while the call runs', async () => {
    const running = createDeferred<string>();
    const { result } = renderHook(() => useAction((suffix: string) => running.promise.then((value) => value + suffix)));
    expect(result.current).toMatchObject({ pending: false, error: undefined });
    let outcome: Promise<string | undefined> | undefined;
    act(() => {
      outcome = result.current.perform('!');
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      running.resolve('done');
      await outcome;
    });
    await expect(outcome).resolves.toBe('done!');
    expect(result.current.pending).toBe(false);
  });

  it('runs one call at a time: a second call while the first runs returns undefined', async () => {
    const running = createDeferred<string>();
    const run = vi.fn(() => running.promise);
    const { result } = renderHook(() => useAction(run));
    let first: Promise<string | undefined> | undefined;
    let second: Promise<string | undefined> | undefined;
    act(() => {
      first = result.current.perform();
      second = result.current.perform();
    });
    await expect(second).resolves.toBeUndefined();
    await act(async () => {
      running.resolve('done');
      await first;
    });
    expect(run).toHaveBeenCalledOnce();
    await act(async () => {
      await result.current.perform();
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('reports a failure, returns undefined, and clears the error on the next call or on request', async () => {
    const run = vi.fn<() => Promise<string>>().mockRejectedValueOnce('refused').mockResolvedValue('done');
    const { result } = renderHook(() => useAction(run));
    await act(async () => {
      await expect(result.current.perform()).resolves.toBeUndefined();
    });
    expect(result.current).toMatchObject({ pending: false, error: { message: 'refused' } });
    act(() => {
      result.current.clearError();
    });
    expect(result.current.error).toBeUndefined();
    run.mockRejectedValueOnce(new Error('refused again'));
    await act(async () => {
      await result.current.perform();
    });
    expect(result.current.error?.message).toBe('refused again');
    await act(async () => {
      await expect(result.current.perform()).resolves.toBe('done');
    });
    expect(result.current.error).toBeUndefined();
  });
});

describe('ErrorBanner', () => {
  it.each([null, undefined])('renders nothing for %s', (error) => {
    const { container } = render(<ErrorBanner error={error} onRetry={() => {}} />);
    expect(container.textContent).toBe('');
  });

  it('shows the message with a title and without a retry when none is given', () => {
    render(<ErrorBanner error={new Error('Ledger unavailable')} title="Could not load pools" />);
    expect(screen.getByText('Could not load pools')).toBeDefined();
    expect(screen.getByText(/Ledger unavailable/)).toBeDefined();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('retries on request', () => {
    const onRetry = vi.fn();
    render(<ErrorBanner error={new Error('Ledger unavailable')} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: /dismiss|close/i })).toBeNull();
  });
});
