import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNow } from '../app/useNow';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('countdown clock', () => {
  it('reaches the deadline before stopping its timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const deadline = 1_000;
    const { result } = renderHook(() => useNow(Date.now() < deadline));

    await act(async () => vi.advanceTimersByTimeAsync(deadline));

    expect(result.current).toBe(deadline);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the current clock when data arrives after its deadline without an active timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { result, rerender } = renderHook(({ deadline }) => useNow(Date.now() < deadline), {
      initialProps: { deadline: 0 },
    });

    vi.setSystemTime(2_000);
    rerender({ deadline: 1_000 });

    expect(result.current).toBe(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops rendering while hidden and refreshes immediately when visible again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders += 1;
      return useNow(true);
    });

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(result.current).toBe(1_000);
    visibility = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(vi.getTimerCount()).toBe(0);
    const beforeHidden = renders;

    await act(async () => vi.advanceTimersByTimeAsync(59_000));
    expect(renders).toBe(beforeHidden);
    expect(result.current).toBe(1_000);

    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current).toBe(60_000);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(result.current).toBe(61_000);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts only when active and visible, and still reads current time on inactive renders', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let visibility: DocumentVisibilityState = 'hidden';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const { result, rerender } = renderHook(({ active }) => useNow(active), {
      initialProps: { active: false },
    });
    expect(vi.getTimerCount()).toBe(0);
    rerender({ active: true });
    expect(vi.getTimerCount()).toBe(0);

    vi.setSystemTime(5_000);
    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(result.current).toBe(5_000);
    expect(vi.getTimerCount()).toBe(1);

    rerender({ active: false });
    expect(vi.getTimerCount()).toBe(0);
    visibility = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    vi.setSystemTime(7_000);
    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(vi.getTimerCount()).toBe(0);
    rerender({ active: false });
    expect(result.current).toBe(7_000);
  });

  it('recognizes a deadline crossed while hidden before leaving another timer running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const { result } = renderHook(() => useNow(Date.now() < 1_000));

    visibility = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    visibility = 'visible';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));

    expect(result.current).toBe(2_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
