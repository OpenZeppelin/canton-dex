import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAsync } from '../app/useAsync';
import { BACKGROUND_POLL_MS, PENDING_OPERATION_POLL_MS, pollingInterval } from '../app/polling';
import { isReconciling, isSettling } from '../features/onboarding/progress';
import type { Onboarding, OnboardingStatus } from '../lib/api/types';

afterEach(() => vi.useRealTimers());

function at(status: OnboardingStatus): Onboarding {
  return { status } as Onboarding;
}

describe('what a screen keeps watching', () => {
  it.each([
    'AWAITING_REVIEW_AND_PARTY',
    'AWAITING_REVIEW',
    'AWAITING_PARTY',
    'PARTY_SUBMITTING',
    'LEDGER_PENDING',
    'LEDGER_SUBMITTING',
  ] as const)('keeps watching %s, which moves without the reader', (status) => {
    expect(isSettling(at(status))).toBe(true);
  });

  it.each(['PARTY_UNRESOLVED', 'LEDGER_UNRESOLVED'] as const)(
    'keeps watching %s, because the venue reconciles it',
    (status) => {
      expect(isSettling(at(status))).toBe(true);
      expect(isReconciling(at(status))).toBe(true);
    },
  );

  it.each(['COMPLETED', 'REJECTED', 'PARTY_CONFLICT'] as const)('stops at %s, which nothing will move', (status) => {
    expect(isSettling(at(status))).toBe(false);
    expect(isReconciling(at(status))).toBe(false);
  });
});

describe('an operator queue left open', () => {
  it('is still asking after ten minutes', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => []);
    renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * BACKGROUND_POLL_MS);
    });
    const before = run.mock.calls.length;
    expect(before).toBe(11);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
    });
    expect(run.mock.calls.length).toBe(before + 1);
  });

  it('asks once per interval, never twice at a time', async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let peak = 0;
    const run = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      inFlight -= 1;
      return [];
    });
    renderHook(() => useAsync(run, [], { pollWhile: () => true }));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(peak).toBe(1);
  });

  it('stops for good once the screen is gone', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => []);
    const view = renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });

    view.unmount();
    const after = run.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(run.mock.calls.length).toBe(after);
  });
});

describe('a venue that keeps refusing', () => {
  it('leaves a first failure to the screen retry control', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => {
      throw new Error('The venue is unreachable');
    });
    const { result } = renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(run).toHaveBeenCalledOnce();
    expect(result.current.error?.message).toBe('The venue is unreachable');

    act(() => result.current.reload());
    await act(async () => {
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is asked less often, and at once again after it answers', async () => {
    vi.useFakeTimers();
    let answer: 'ok' | 'fail' = 'fail';
    const run = vi.fn(async () => {
      if (answer === 'fail') throw new Error('The venue is unreachable');
      return ['value'];
    });
    const { result } = renderHook(() => useAsync(run, [], { pollWhile: () => true, retryInitialError: true }));
    await act(async () => {
      await Promise.resolve();
    });

    // A background feed has no retry control on screen, so it keeps asking
    // with backoff even when its first answer never landed.
    expect(run.mock.calls.length).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(run.mock.calls.length).toBeGreaterThan(1);
    expect(run.mock.calls.length).toBeLessThan(10);
    answer = 'ok';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current.data).toEqual(['value']);
    expect(result.current.error).toBeUndefined();
  });

  it('refreshes a passive feed once a minute by default', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => []);
    renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS - 1);
    });
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe('a poll that fails after data has landed', () => {
  it('keeps watching, and the next success clears the error', async () => {
    vi.useFakeTimers();
    let answer: 'ok' | 'fail' = 'ok';
    const run = vi.fn(async () => {
      if (answer === 'fail') throw new Error('The venue is unreachable');
      return ['value'];
    });
    const { result } = renderHook(() =>
      useAsync(run, [], { pollWhile: () => true, intervalMs: PENDING_OPERATION_POLL_MS }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.data).toEqual(['value']);

    answer = 'fail';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    // The record stays on screen beside the error.
    expect(result.current.error?.message).toBe('The venue is unreachable');
    expect(result.current.data).toEqual(['value']);

    answer = 'ok';
    // The first refusal doubles the wait, so the next read is six seconds out.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(result.current.error).toBeUndefined();
  });

  it('keeps an active poll after a manual refresh fails', async () => {
    vi.useFakeTimers();
    const run = vi
      .fn()
      .mockResolvedValueOnce(['value'])
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(['fresh']);
    const view = renderHook(() =>
      useAsync(run, [], {
        pollWhile: () => true,
        intervalMs: PENDING_OPERATION_POLL_MS,
      }),
    );
    await act(async () => {});
    await act(async () => view.result.current.reload());
    expect(view.result.current.error?.message).toBe('offline');
    await act(async () => vi.advanceTimersByTimeAsync(2 * PENDING_OPERATION_POLL_MS));
    expect(run).toHaveBeenCalledTimes(3);
    expect(view.result.current.data).toEqual(['fresh']);
    expect(view.result.current.error).toBeUndefined();
    view.unmount();
  });

  it.each(['one-shot', 'finished poll'] as const)('keeps a failed %s refresh under manual control', async (kind) => {
    vi.useFakeTimers();
    const run = vi.fn().mockResolvedValueOnce(['done']).mockRejectedValue(new Error('offline'));
    const view = renderHook(() => useAsync(run, [], kind === 'finished poll' ? { pollWhile: () => false } : {}));
    await act(async () => {});
    await act(async () => view.result.current.reload());
    expect(view.result.current.data).toEqual(['done']);
    expect(view.result.current.error?.message).toBe('offline');
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(3 * BACKGROUND_POLL_MS));
    expect(run).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});

describe('a tab that goes away mid-read', () => {
  function hide(visibility: { state: DocumentVisibilityState }) {
    visibility.state = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  }

  function show(visibility: { state: DocumentVisibilityState }) {
    visibility.state = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
  }

  it('drops the read, resumes with exactly one, and ignores the late answer', async () => {
    const visibility = { state: 'visible' as DocumentVisibilityState };
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility.state);

    const settle: ((value: string[]) => void)[] = [];
    const signals: AbortSignal[] = [];
    const run = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string[]>((resolve) => {
          signals.push(signal);
          settle.push(resolve);
        }),
    );
    const { result } = renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledTimes(1);

    hide(visibility);
    expect(signals[0]?.aborted).toBe(true);

    show(visibility);
    await act(async () => {
      await Promise.resolve();
    });
    // Exactly one new read, never two racing each other.
    expect(run).toHaveBeenCalledTimes(2);

    // The read the reader walked away from answers late, and is ignored.
    await act(async () => {
      settle[0]!(['stale']);
      await Promise.resolve();
    });
    expect(result.current.data).toBeUndefined();

    await act(async () => {
      settle[1]!(['fresh']);
      await Promise.resolve();
    });
    expect(result.current.data).toEqual(['fresh']);

    vi.restoreAllMocks();
  });

  it('leaves no spinner behind when it drops the read', async () => {
    const visibility = { state: 'visible' as DocumentVisibilityState };
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility.state);
    const { result } = renderHook(() => useAsync(() => new Promise<string[]>(() => {}), [], { pollWhile: () => true }));
    expect(result.current.loading).toBe(true);

    hide(visibility);

    expect(result.current.loading).toBe(false);
    vi.restoreAllMocks();
  });

  it('stops scheduling once the answer says there is nothing more to come', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ['done']);
    renderHook(() => useAsync(run, [], { pollWhile: (data) => data[0] !== 'done' }));
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('polling policy for visible work', () => {
  it('retries a new subject even when the previous subject finished polling', async () => {
    vi.useFakeTimers();
    const run = vi
      .fn<(subject: string) => Promise<{ done: boolean }>>()
      .mockResolvedValueOnce({ done: true })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ done: false });
    const view = renderHook(
      ({ subject }) =>
        useAsync(() => run(subject), [subject], {
          pollWhile: (value) => !value.done,
          retryInitialError: true,
        }),
      { initialProps: { subject: 'A' } },
    );
    await act(async () => {});
    expect(view.result.current.data).toEqual({ done: true });
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => view.rerender({ subject: 'B' }));
    expect(view.result.current.data).toBeUndefined();
    expect(view.result.current.error?.message).toBe('offline');
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(run.mock.calls.map(([subject]) => subject)).toEqual(['A', 'B', 'B']);
    expect(view.result.current.data).toEqual({ done: false });
    expect(view.result.current.error).toBeUndefined();
    view.unmount();
  });

  it('drops a scheduled poll when its current predicate stops watching', async () => {
    vi.useFakeTimers();
    const run = vi.fn(async () => ['value']);
    const view = renderHook(
      ({ watching }) =>
        useAsync(run, [], {
          pollWhile: () => watching,
          intervalMs: PENDING_OPERATION_POLL_MS,
        }),
      { initialProps: { watching: true } },
    );
    await act(async () => {});
    view.rerender({ watching: false });
    await act(async () => vi.advanceTimersByTimeAsync(3 * BACKGROUND_POLL_MS));
    expect(run).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it('uses the latest answer and keeps an inline selector stable across renders', async () => {
    vi.useFakeTimers();
    const run = vi.fn().mockResolvedValueOnce({ pending: true }).mockResolvedValue({ pending: false });
    const view = renderHook(() =>
      useAsync(run, [], {
        pollWhile: () => true,
        intervalMs: (value: { pending: boolean } | undefined) => pollingInterval(value?.pending ?? false),
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_OPERATION_POLL_MS - 1);
    });
    view.rerender();
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS - 1);
    });
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('backs off an active confirmation and returns to its last successful cadence', async () => {
    vi.useFakeTimers();
    const run = vi
      .fn()
      .mockResolvedValueOnce({ pending: true })
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ pending: true });
    renderHook(() =>
      useAsync(run, [], {
        pollWhile: () => true,
        intervalMs: (value: { pending: boolean } | undefined) => pollingInterval(value?.pending ?? false),
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_OPERATION_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * PENDING_OPERATION_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * PENDING_OPERATION_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(PENDING_OPERATION_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('owns no timer while hidden and reads immediately on return or explicit reload', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'hidden';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const run = vi.fn(async () => []);
    const view = renderHook(() => useAsync(run, [], { pollWhile: () => true }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => {
      view.result.current.reload();
    });
    expect(run).toHaveBeenCalledTimes(2);
    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * BACKGROUND_POLL_MS);
    });
    expect(run).toHaveBeenCalledTimes(2);
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(run).toHaveBeenCalledTimes(3);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
  });
});
