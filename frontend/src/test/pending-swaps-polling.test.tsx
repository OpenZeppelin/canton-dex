import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_POLL_MS, PENDING_OPERATION_POLL_MS } from '../app/polling';
import { DexProvider } from '../app/runtime';
import { PendingSwaps } from '../features/swap/PendingSwaps';
import { SwapTicket } from '../features/swap/SwapTicket';
import type { DexClient } from '../lib/api/port';
import { keycloakSession, testClient } from './clients';
import { BALANCES, POOL, POOL_ID, POOL_SUMMARY, PREPARATION, swap, TRADER } from './venue-fixtures';
import { testWallet } from './wallets';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('pending swap observations', () => {
  it('hands its read to the ticket and resumes after confirmation consumes the signature', async () => {
    vi.useFakeTimers();
    const preparation = swap({ status: 'PREPARED', submittedAt: null });
    let current = preparation;
    const get = vi.fn<DexClient['swaps']['get']>(async () => current);
    const submit = vi.fn<DexClient['swaps']['submit']>().mockRejectedValue(new Error('Submission response lost'));
    const client = testClient({ swaps: { get, prepare: async () => PREPARATION, submit } });
    const sign = vi.fn(async () => 'signed-swap');
    const signer = { sign };
    const idleRead = { error: undefined, loading: false, reload: vi.fn() };
    const balances = { ...idleRead, data: BALANCES };
    const pool = { ...idleRead, data: POOL };
    const onChanged = vi.fn();

    function Transfer() {
      const [ticketOpen, setTicketOpen] = useState(false);
      const [heldRequestId, setHeldRequestId] = useState<string>();
      return (
        <>
          <button onClick={() => setTicketOpen((open) => !open)}>{ticketOpen ? 'Close ticket' : 'Open ticket'}</button>
          <PendingSwaps
            swaps={[preparation]}
            balances={BALANCES.balances}
            signer={signer}
            openPoolIds={[POOL_ID]}
            onClosed={vi.fn()}
            onChanged={onChanged}
            heldRequestId={heldRequestId}
          />
          {ticketOpen ? (
            <SwapTicket
              pools={[POOL_SUMMARY]}
              accessUnavailable={false}
              pool={pool}
              pause={POOL_SUMMARY}
              poolId={POOL_ID}
              onPoolId={vi.fn()}
              balances={balances}
              signer={signer}
              onDispatched={vi.fn()}
              unresolvedSwapId={undefined}
              swaps={[]}
              onSubmitted={vi.fn()}
              onRequestId={setHeldRequestId}
            />
          ) : null}
        </>
      );
    }

    await act(async () => {
      render(
        <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
          <Transfer />
        </DexProvider>,
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    });
    expect(sign).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();

    current = swap({ status: 'READY' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open ticket' }));
    });
    expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
    const ticketReads = get.mock.calls.length;
    const pendingChanges = onChanged.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(get).toHaveBeenCalledTimes(ticketReads + 1);
    expect(onChanged).toHaveBeenCalledTimes(pendingChanges);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close ticket' }));
    });
    expect(get).toHaveBeenCalledTimes(ticketReads + 2);
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(get).toHaveBeenCalledTimes(ticketReads + 3);

    current = swap({ status: 'SETTLED', amountOut: '2950' });
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(get).toHaveBeenCalledTimes(ticketReads + 4);
    await act(async () => vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS));
    expect(get).toHaveBeenCalledTimes(ticketReads + 4);
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    expect(sign).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });

  it.each(['UNRESOLVED', 'READY', 'BLOCKED', 'EXPIRED'] as const)(
    'stops reading a finished continuation while another remains %s',
    async (status) => {
      vi.useFakeTimers();
      const first = swap({ swapId: 'first-swap', quoteId: 'first-quote', status: 'PREPARED', submittedAt: null });
      const second = swap({ swapId: 'second-swap', quoteId: 'second-quote', status: 'PREPARED', submittedAt: null });
      const candidates = [first, second];
      const current = new Map(candidates.map((request) => [request.swapId, request]));
      const get = vi.fn<DexClient['swaps']['get']>(async (id) => current.get(id)!);
      const prepare = vi.fn<DexClient['swaps']['prepare']>(async ({ quoteId }) => {
        const request = candidates.find((request) => request.quoteId === quoteId)!;
        return { ...PREPARATION, preparationId: request.swapId, swapId: request.swapId };
      });
      const submit = vi.fn<DexClient['swaps']['submit']>(async ({ preparationId }) => {
        const request = swap({ ...current.get(preparationId)!, status });
        current.set(request.swapId, request);
        return request;
      });
      const sign = vi.fn(async () => 'signed-swap');
      const client = testClient({ swaps: { get, prepare, submit } });

      await act(async () => {
        render(
          <DexProvider client={client} session={keycloakSession(TRADER)} wallet={testWallet()}>
            <PendingSwaps
              swaps={candidates}
              balances={BALANCES.balances}
              signer={{ sign }}
              openPoolIds={[POOL_ID]}
              onClosed={vi.fn()}
              onChanged={vi.fn()}
            />
          </DexProvider>,
        );
      });
      await act(async () => {
        fireEvent.click(screen.getAllByRole('button', { name: 'Continue' })[0]!);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      });
      expect(sign).toHaveBeenCalledTimes(2);
      expect(submit).toHaveBeenCalledTimes(2);

      current.set(first.swapId, swap({ ...first, status: 'SETTLED', amountOut: '2950' }));
      const interval = status === 'UNRESOLVED' ? PENDING_OPERATION_POLL_MS : BACKGROUND_POLL_MS;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(interval);
      });
      const readsOf = (id: string) => get.mock.calls.filter(([requestId]) => requestId === id).length;
      const finalReads = readsOf(first.swapId);
      const pendingReads = readsOf(second.swapId);
      expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * interval);
      });
      expect(readsOf(first.swapId)).toBe(finalReads);
      expect(readsOf(second.swapId)).toBe(pendingReads + 3);
      // Stale preparations still supplied by the pending feed cannot become signable again.
      expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
      expect(sign).toHaveBeenCalledTimes(2);
      expect(submit).toHaveBeenCalledTimes(2);

      current.set(second.swapId, swap({ ...second, status: 'WITHDRAWN' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(interval);
      });
      const finishedReads = get.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BACKGROUND_POLL_MS);
      });
      expect(get).toHaveBeenCalledTimes(finishedReads);
      expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();
    },
  );
});
