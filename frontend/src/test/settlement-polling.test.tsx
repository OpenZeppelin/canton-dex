import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_POLL_MS, PENDING_OPERATION_POLL_MS, ACTIVE_PREVIEW_POLL_MS } from '../app/polling';
import { DexProvider } from '../app/runtime';
import type { DexClient } from '../lib/api/port';
import type { SettlementPreview } from '../lib/api/types';
import {
  batchesPollInterval,
  monitoringPollInterval,
  monitoringStaleSeconds,
  requestsPollInterval,
} from '../features/settlement/polling';
import { runBlocker } from '../features/settlement/preview';
import { rowOf } from '../features/settlement/queueRows';
import { usePreview } from '../features/settlement/usePreview';
import { keycloakSession, testClient } from './clients';
import { monitoring, OPERATOR, POOL_ID, preview, settlement, swap } from './venue-fixtures';

const NEXT_POOL_VERSION = '00state0002:00config0001';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('settlement polling cadence', () => {
  it('leaves an idle pool, queued requests and completed batches at one minute', () => {
    expect(monitoringPollInterval(monitoring())).toBe(BACKGROUND_POLL_MS);
    expect(batchesPollInterval([settlement()])).toBe(BACKGROUND_POLL_MS);
    for (const status of ['READY', 'BLOCKED', 'EXPIRED', 'PREPARED'] as const) {
      expect(requestsPollInterval([{ type: 'swap', request: swap({ status }), deferred: false }])).toBe(
        BACKGROUND_POLL_MS,
      );
    }
  });

  it('follows executing batches and submitted requests every three seconds', () => {
    for (const status of ['PREPARING', 'SUBMITTING', 'UNRESOLVED'] as const) {
      const batch = settlement({ status });
      expect(batchesPollInterval([batch])).toBe(PENDING_OPERATION_POLL_MS);
      expect(monitoringPollInterval(monitoring({ activeSettlement: batch }))).toBe(PENDING_OPERATION_POLL_MS);
    }
    for (const status of [
      'SUBMITTING',
      'UNRESOLVED',
      'SETTLING',
      'CANCELLING',
      'WITHDRAWING',
      'WITHDRAWAL_UNRESOLVED',
    ] as const) {
      expect(requestsPollInterval([{ type: 'swap', request: swap({ status }), deferred: false }])).toBe(
        PENDING_OPERATION_POLL_MS,
      );
    }
  });

  it('adjusts only monitoring labels to the cadence', () => {
    expect(monitoringStaleSeconds(monitoring())).toBe(120);
    expect(monitoringStaleSeconds(monitoring({ activeSettlement: settlement({ status: 'SUBMITTING' }) }))).toBe(30);
  });
});

interface PreviewInput {
  now: number;
  active: boolean;
  poolVersion?: string;
  family?: 'swap' | 'deposit';
}

async function previewReader(
  active: boolean,
  value = preview(),
  read = vi.fn<DexClient['admin']['settlements']['preview']>(async () => value),
) {
  const client = testClient({ settlements: { preview: read } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <DexProvider client={client} session={keycloakSession(OPERATOR)}>
      {children}
    </DexProvider>
  );
  const now = Date.now();
  const hook = renderHook<ReturnType<typeof usePreview>, PreviewInput>(
    ({ now, active, poolVersion, family = 'swap' }: PreviewInput) =>
      usePreview({
        poolId: POOL_ID,
        family,
        retryOf: null,
        active,
        poolVersion,
        policyVersion: undefined,
        queue: undefined,
        paused: false,
        now,
      }),
    { wrapper, initialProps: { now, active } },
  );
  await act(async () => {
    await Promise.resolve();
  });
  return { ...hook, read, now };
}

describe('visible settlement previews', () => {
  it('does not turn a failed manual refresh of an idle preview into periodic reads', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(false, preview({ steps: [] }));
    hook.read.mockRejectedValue(new Error('offline'));
    await act(async () => hook.result.current.reload());
    expect(hook.result.current.error?.message).toBe('offline');
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => vi.advanceTimersByTimeAsync(3 * BACKGROUND_POLL_MS));
    expect(hook.read).toHaveBeenCalledTimes(2);
  });

  it('lets a pending projection observe a changed pool before asking for another', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(true);
    let finish!: (value: SettlementPreview) => void;
    hook.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PREVIEW_POLL_MS));
    const signal = hook.read.mock.calls[1]?.[3]?.signal;
    expect(hook.result.current.loading).toBe(false);
    const version = NEXT_POOL_VERSION;
    hook.rerender({ now: Date.now(), active: true, poolVersion: version });
    expect(hook.result.current.stale).toBe(true);
    expect(hook.read).toHaveBeenCalledTimes(2);
    expect(signal?.aborted).toBe(false);
    const fresh = preview({
      pool: { ...preview().pool, version },
      selection: { ...preview().selection, stateVersion: version },
    });
    await act(async () => finish(fresh));
    expect(hook.result.current.stale).toBe(false);
    expect(hook.read).toHaveBeenCalledTimes(2);
  });

  it('refreshes once after a pending projection actually returns an old pool version', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(true);
    let finish!: (value: SettlementPreview) => void;
    hook.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PREVIEW_POLL_MS));
    const version = NEXT_POOL_VERSION;
    hook.rerender({ now: Date.now(), active: true, poolVersion: version });
    const fresh = preview({
      pool: { ...preview().pool, version },
      selection: { ...preview().selection, stateVersion: version },
    });
    hook.read.mockResolvedValue(fresh);
    await act(async () => finish(preview()));
    expect(hook.read).toHaveBeenCalledTimes(3);
    expect(hook.result.current.stale).toBe(false);
  });

  it('does not restart a projection still pending when runnable work resumes', async () => {
    vi.useFakeTimers();
    let finish!: (value: SettlementPreview) => void;
    const read = vi
      .fn<DexClient['admin']['settlements']['preview']>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(preview());
    const hook = await previewReader(false, preview(), read);
    hook.rerender({ now: Date.now(), active: true });
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[3]?.signal?.aborted).toBe(false);
    await act(async () => finish(preview()));
    await act(async () => vi.advanceTimersByTimeAsync(ACTIVE_PREVIEW_POLL_MS));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('cancels a replaced queue without letting its late answer clear the new projection owner', async () => {
    vi.useFakeTimers();
    const finish: ((value: SettlementPreview) => void)[] = [];
    const read = vi.fn<DexClient['admin']['settlements']['preview']>(
      () =>
        new Promise((resolve) => {
          finish.push(resolve);
        }),
    );
    const hook = await previewReader(true, preview(), read);
    hook.rerender({ now: Date.now(), active: true, family: 'deposit' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    await act(async () => finish[0]!(preview()));
    const version = NEXT_POOL_VERSION;
    hook.rerender({
      now: Date.now(),
      active: true,
      family: 'deposit',
      poolVersion: version,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]?.[3]?.signal?.aborted).toBe(false);
    await act(async () =>
      finish[1]!(
        preview({
          pool: { ...preview().pool, version },
          selection: {
            ...preview().selection,
            type: 'deposit',
            stateVersion: version,
          },
        }),
      ),
    );
    expect(hook.result.current.data?.selection.type).toBe('deposit');
    expect(hook.result.current.stale).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads once without runnable work and still blocks a preview older than thirty seconds', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    hook.rerender({ now: Date.now(), active: false });
    expect(hook.read).toHaveBeenCalledTimes(1);
    expect(hook.result.current.stale).toBe(true);
    expect(
      runBlocker({
        preview: hook.result.current,
        rows: [rowOf({ type: 'swap', request: swap(), deferred: false })],
        now: Date.now(),
        inFlight: false,
        unresolved: false,
        paused: false,
        busy: false,
      }),
    ).toBe('Refresh the preview');
  });

  it('keeps an aged empty queue idle without restarting its preview reads', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(false, preview({ steps: [] }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(73_000);
    });
    hook.rerender({ now: Date.now(), active: false });
    expect(hook.read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(hook.result.current.stale).toBe(true);
    const conditions = {
      preview: hook.result.current,
      rows: [],
      now: Date.now(),
      inFlight: false,
      unresolved: false,
      paused: false,
      busy: false,
    };
    expect(runBlocker(conditions)).toBe('Nothing to settle');
    expect(runBlocker({ ...conditions, rows: undefined })).toBe('Refresh the preview');
    expect(
      runBlocker({
        ...conditions,
        rows: [rowOf({ type: 'swap', request: swap(), deferred: false })],
      }),
    ).toBe('Refresh the preview');
    expect(
      runBlocker({
        ...conditions,
        preview: { ...hook.result.current, loading: true },
      }),
    ).toBe('Refreshing the preview');
    expect(
      runBlocker({
        ...conditions,
        preview: { ...hook.result.current, error: new Error('Unavailable') },
      }),
    ).toBe('Could not refresh the preview');
  });

  it('starts periodic reads when work becomes runnable without changing the preview basis', async () => {
    vi.useFakeTimers();
    const hook = await previewReader(false);
    expect(hook.read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      hook.rerender({ now: Date.now(), active: true });
    });
    expect(hook.read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_PREVIEW_POLL_MS);
    });
    expect(hook.read).toHaveBeenCalledTimes(3);
  });

  it('refreshes runnable work every ten seconds and stops when hidden', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const hook = await previewReader(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_PREVIEW_POLL_MS - 1);
    });
    expect(hook.read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(hook.read).toHaveBeenCalledTimes(2);
    visibility = 'hidden';
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
    });
    expect(hook.read).toHaveBeenCalledTimes(2);
    visibility = 'visible';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(hook.read).toHaveBeenCalledTimes(3);
  });
});
