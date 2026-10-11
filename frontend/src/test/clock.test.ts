import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useNow } from '../app/useNow';

afterEach(() => vi.useRealTimers());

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
});
