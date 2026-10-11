import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NotificationProvider, useNotifications } from '../app/notifications';
import { useAction } from '../app/useAsync';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('shared action ownership', () => {
  it('runs one action for concurrent calls and refreshes notifications once after completion', async () => {
    const answer = deferred<string>();
    const run = vi.fn(() => answer.promise);
    const { result } = renderHook(() => ({ action: useAction(run), revision: useNotifications().revision }), {
      wrapper: NotificationProvider,
    });
    let first!: Promise<string | undefined>;
    let repeated!: Promise<string | undefined>;

    act(() => {
      first = result.current.action.perform();
      repeated = result.current.action.perform();
    });
    await expect(repeated).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
    expect(result.current.action.pending).toBe(true);
    expect(result.current.revision).toBe(0);

    await act(async () => {
      answer.resolve('committed');
      await expect(first).resolves.toBe('committed');
    });
    expect(result.current.action.pending).toBe(false);
    expect(result.current.revision).toBe(1);
  });

  it('releases a failed action for retry and clears its prior error', async () => {
    const answer = deferred<string>();
    const run = vi.fn<() => Promise<string>>().mockReturnValueOnce(answer.promise).mockResolvedValueOnce('retried');
    const { result } = renderHook(() => useAction(run));
    let first!: Promise<string | undefined>;

    act(() => {
      first = result.current.perform();
    });
    await act(async () => {
      answer.reject(new Error('Action refused'));
      await expect(first).resolves.toBeUndefined();
    });
    expect(result.current.pending).toBe(false);
    expect(result.current.error?.message).toBe('Action refused');

    await act(async () => {
      await expect(result.current.perform()).resolves.toBe('retried');
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBe(false);
    expect(result.current.error).toBeUndefined();
  });

  it('releases the latch after a synchronous throw and respects observation opt-out', async () => {
    const run = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => {
        throw new Error('Invalid action');
      })
      .mockResolvedValueOnce('retried');
    const { result } = renderHook(
      () => ({ action: useAction(run, { observe: false }), revision: useNotifications().revision }),
      { wrapper: NotificationProvider },
    );

    await act(async () => {
      await expect(result.current.action.perform()).resolves.toBeUndefined();
    });
    expect(result.current.action.error?.message).toBe('Invalid action');
    await act(async () => {
      await expect(result.current.action.perform()).resolves.toBe('retried');
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(result.current.action.pending).toBe(false);
    expect(result.current.revision).toBe(0);
  });
});
