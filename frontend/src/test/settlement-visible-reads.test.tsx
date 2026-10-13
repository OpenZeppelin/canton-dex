import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { PoolSettlement } from '../features/settlement/PoolSettlement';
import type { DexClient } from '../lib/api/port';
import { DomainError } from '../lib/api/types';
import type {
  SettlementHistoryQuery,
  SettlementPreview,
  SettlementRequest,
  SettlementRequestRef,
} from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { recordRunIntent } from '../lib/runKey';
import {
  monitoring,
  OPERATOR,
  POLICIES,
  POOL,
  POOL_ID,
  preview,
  previewStep,
  settlement,
  swap,
} from './venue-fixtures';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-12T12:00:00Z'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function workspace(
  requests: SettlementRequest[] = [{ type: 'swap', request: swap(), deferred: false }],
  observed = monitoring(),
) {
  const batchPreview = vi.fn(() => Promise.resolve(preview(requests.length === 0 ? { steps: [] } : {})));
  const requestPreview = vi.fn((_poolId: string, request: SettlementRequestRef) =>
    Promise.resolve(preview({ steps: [previewStep({ request })] })),
  );
  const history = vi.fn((_poolId: string, _query: SettlementHistoryQuery = {}) =>
    Promise.resolve({ items: [], nextCursor: null }),
  );
  const readMonitoring = vi.fn(() => Promise.resolve(observed));
  const get = vi
    .fn<DexClient['admin']['settlements']['get']>()
    .mockRejectedValue(new DomainError('No batch', 'NOT_FOUND'));
  const run = vi.fn<DexClient['admin']['settlements']['run']>();
  const client = testClient({
    settlements: {
      requests: () => Promise.resolve(requests),
      list: () => Promise.resolve([]),
      policy: (_poolId, type) => Promise.resolve(POLICIES[type]),
      history,
      preview: batchPreview,
      previewRequest: requestPreview,
      get,
      run,
    },
  });
  render(
    <DexProvider client={client} session={keycloakSession(OPERATOR)}>
      <PoolSettlement
        pool={POOL}
        pausing={{ pending: false, error: undefined, set: () => {} }}
        readMonitoring={readMonitoring}
      />
    </DexProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return {
    batchPreview,
    requestPreview,
    history,
    readMonitoring,
    get,
    run,
    fullHistoryReads: () => history.mock.calls.filter(([, query]) => query?.limit === 25).length,
  };
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
    await Promise.resolve();
  });
}

async function advance(milliseconds: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}

describe('settlement reads for the visible panel', () => {
  it('keeps previews under manual control during an executing batch and resumes immediately afterward', async () => {
    const reads = await workspace(undefined, monitoring({ activeSettlement: settlement({ status: 'SUBMITTING' }) }));
    await click('Open queue, Swaps');
    const runBatch = screen.getByRole('button', { name: 'Run batch' });
    expect(reads.batchPreview).toHaveBeenCalledOnce();
    expect(runBatch).toHaveAccessibleDescription('A batch is in flight');
    await advance(35_000);
    expect(reads.batchPreview).toHaveBeenCalledOnce();
    expect(reads.readMonitoring.mock.calls.length).toBeGreaterThan(10);

    const region = screen.getByRole('region', { name: 'Swaps · next batch' });
    await act(async () => fireEvent.click(within(region).getByRole('button', { name: 'Refresh' })));
    expect(reads.batchPreview).toHaveBeenCalledTimes(2);
    await advance(20_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(2);
    await act(async () => {
      const queue = screen.getByRole('table', { name: 'Swap queue' });
      fireEvent.click(
        within(queue).getByRole('button', {
          name: 'Details for request swap-0001',
        }),
      );
    });
    const runRequest = screen.getByRole('button', { name: 'Run request' });
    expect(runRequest).toBeDisabled();
    expect(reads.requestPreview).toHaveBeenCalledOnce();
    await advance(10_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(2);
    expect(reads.requestPreview).toHaveBeenCalledOnce();

    reads.readMonitoring.mockResolvedValue(monitoring());
    await advance(3_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(3);
    expect(reads.requestPreview).toHaveBeenCalledTimes(2);
    expect(runBatch).toBeEnabled();
    expect(runRequest).toBeEnabled();
    await advance(10_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(4);
    expect(reads.requestPreview).toHaveBeenCalledTimes(3);
  });

  it('stops periodic projections while a saved run is unanswered and resumes after its answer', async () => {
    const intent = recordRunIntent(OPERATOR.accountId, POOL_ID, preview().selection);
    const reads = await workspace();
    await click('Open queue, Swaps');
    expect(reads.batchPreview).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Run batch' })).toHaveAccessibleDescription('The last run is unresolved');
    await advance(35_000);
    expect(reads.batchPreview).toHaveBeenCalledOnce();
    const batch = settlement({
      settlementId: intent.idempotencyKey,
      status: 'CONFIRMED',
    });
    reads.run.mockResolvedValue(batch);
    reads.get.mockResolvedValue(batch);
    await click('Retry this run');
    expect(reads.run).toHaveBeenCalledWith(POOL_ID, intent);
    expect(reads.batchPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Run batch' })).toBeEnabled();
    await advance(10_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(3);
  });

  it('keeps an empty queue idle and reports refreshing only during an actual refresh', async () => {
    const reads = await workspace([]);
    await click('Open queue, Swaps');
    const run = screen.getByRole('button', { name: 'Run batch' });
    const region = screen.getByRole('region', { name: 'Swaps · next batch' });
    expect(run).toHaveAccessibleDescription('Nothing to settle');
    expect(run).toBeDisabled();

    await advance(73_000);

    expect(reads.batchPreview).toHaveBeenCalledTimes(1);
    expect(run).toHaveAccessibleDescription('Nothing to settle');
    expect(run).toBeDisabled();
    expect(within(region).queryByText(/refreshing/i)).not.toBeInTheDocument();
    expect(within(region).getByText('· out of date')).toBeInTheDocument();

    let finish!: (value: SettlementPreview) => void;
    reads.batchPreview.mockImplementationOnce(
      () =>
        new Promise<SettlementPreview>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      fireEvent.click(within(region).getByRole('button', { name: 'Refresh' }));
    });
    expect(run).toHaveAccessibleDescription('Refreshing the preview');
    expect(within(region).getByText('· refreshing')).toBeInTheDocument();
    expect(run).toBeDisabled();

    await act(async () => finish(preview({ steps: [] })));
    expect(run).toHaveAccessibleDescription('Nothing to settle');
    expect(run).toBeDisabled();
    expect(within(region).queryByText(/refreshing|out of date/i)).not.toBeInTheDocument();
    expect(reads.batchPreview).toHaveBeenCalledTimes(2);
  });

  it('keeps monitoring and queue summaries live without hidden previews or full history reads', async () => {
    const reads = await workspace();
    expect(screen.getByRole('heading', { name: 'Queues' })).toBeInTheDocument();

    await advance(65_000);

    expect(reads.readMonitoring.mock.calls.length).toBeGreaterThan(1);
    expect(reads.history.mock.calls.some(([, query]) => query?.limit === 2)).toBe(true);
    expect(reads.batchPreview).not.toHaveBeenCalled();
    expect(reads.requestPreview).not.toHaveBeenCalled();
    expect(reads.fullHistoryReads()).toBe(0);
  });

  it('reads each panel freshly on entry and stops its reads after navigation away', async () => {
    const reads = await workspace();
    await click('Open queue, Swaps');
    expect(reads.batchPreview).toHaveBeenCalledTimes(1);
    expect(reads.batchPreview).toHaveBeenLastCalledWith(POOL_ID, 'swap', undefined, expect.anything());

    await advance(35_000);
    expect(reads.batchPreview.mock.calls.length).toBeGreaterThan(1);
    expect(reads.fullHistoryReads()).toBe(0);

    await click('History');
    expect(screen.getByRole('heading', { name: 'Batch history' })).toBeInTheDocument();
    expect(reads.fullHistoryReads()).toBe(1);
    const previewsBeforeHistory = reads.batchPreview.mock.calls.length;

    await advance(65_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(previewsBeforeHistory);
    expect(reads.fullHistoryReads()).toBeGreaterThan(1);

    await click('Queues');
    const historyBeforeBoard = reads.fullHistoryReads();
    await advance(35_000);
    expect(reads.batchPreview).toHaveBeenCalledTimes(previewsBeforeHistory);
    expect(reads.fullHistoryReads()).toBe(historyBeforeBoard);

    await click('Open queue, Swaps');
    expect(reads.batchPreview).toHaveBeenCalledTimes(previewsBeforeHistory + 1);
    expect(reads.fullHistoryReads()).toBe(historyBeforeBoard);
    await click('History');
    expect(reads.fullHistoryReads()).toBe(historyBeforeBoard + 1);
  });

  it('keeps the selected request preview fresh independently of the batch preview', async () => {
    const reads = await workspace();
    await click('Open queue, Swaps');
    expect(reads.requestPreview).not.toHaveBeenCalled();

    await act(async () => {
      const queue = screen.getByRole('table', { name: 'Swap queue' });
      fireEvent.click(
        within(queue).getByRole('button', {
          name: 'Details for request swap-0001',
        }),
      );
    });
    expect(reads.requestPreview).toHaveBeenCalledWith(
      POOL_ID,
      { type: 'swap', requestId: 'swap-0001' },
      expect.anything(),
    );
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Run request' })).toBeEnabled();
    const initialReads = reads.requestPreview.mock.calls.length;

    await advance(35_000);

    expect(reads.requestPreview.mock.calls.length).toBeGreaterThan(initialReads);
    expect(within(dialog).getByRole('button', { name: 'Run request' })).toBeEnabled();
    expect(reads.fullHistoryReads()).toBe(0);
  });
});
