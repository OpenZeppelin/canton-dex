import { useCallback, useRef, useState } from 'react';
import { useNotificationPublish } from '../../app/notifications';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import type { PoolDetail, PoolPause, SettlementMonitoring } from '../../lib/api/types';

export type MonitoringRead = (poolId: string, signal: AbortSignal) => Promise<SettlementMonitoring>;

export interface PoolPauseControl {
  /**
   * A change of any pool is waiting for its answer. The venue takes one change
   * at a time from this screen, so no other pool's change can start meanwhile.
   */
  pending: boolean;
  /** Why the venue refused the last change of this pool. */
  error: Error | undefined;
  set: (paused: boolean) => void;
}

export interface OperatorPools {
  /** Every pool the venue runs, each with the newest pause this screen knows. */
  pools: AsyncResult<PoolDetail[]>;
  pausing: (poolId: string) => PoolPauseControl;
  /** Monitoring also reports the venue's pause, even when the catalogue cannot refresh. */
  readMonitoring: MonitoringRead;
}

/** One catalogue read, numbered when it started. */
interface Read {
  started: number;
  pools: PoolDetail[];
}

/** A read or committed change. It replaces every pause numbered below `after`. */
interface Answer extends PoolPause {
  poolId: string;
  after: number;
}

/**
 * The venue's pools as an operator reads them, and the pauses this screen sends.
 *
 * Catalogue and monitoring reads share one sequence. A committed change takes
 * a new number when it answers, so older reads cannot replace it. A later read
 * from either source can report a change made by another operator.
 */
export function usePoolPause(): OperatorPools {
  const client = useDexClient();
  const publish = useNotificationPublish();
  const live = useLive();
  const sequence = useRef(0);
  const [answers, setAnswers] = useState<Readonly<Record<string, Answer>>>({});
  const [target, setTarget] = useState<string>();
  const remember = useCallback(
    (pauses: readonly Omit<Answer, 'after'>[], after: number) => {
      if (!live()) return;
      setAnswers((all) => {
        let next = all;
        for (const pause of pauses) {
          const previous = all[pause.poolId];
          if (previous && previous.after >= after) continue;
          next = {
            ...next,
            [pause.poolId]: { poolId: pause.poolId, paused: pause.paused, pausedAt: pause.pausedAt, after },
          };
        }
        return next;
      });
    },
    [live],
  );
  const read = useAsync(
    async (signal): Promise<Read> => {
      const started = ++sequence.current;
      const pools = await client.admin.listPools({ signal });
      if (!signal.aborted) remember(pools, started);
      return { started, pools };
    },
    [client, remember],
    { pollWhile: () => true },
  );
  const readMonitoring = useCallback<MonitoringRead>(
    async (poolId, signal) => {
      const started = ++sequence.current;
      const monitoring = await client.admin.settlements.monitoring(poolId, { signal });
      if (!signal.aborted && monitoring.pool.poolId === poolId) remember([monitoring.pool], started);
      return monitoring;
    },
    [client, remember],
  );
  const send = useAction((poolId: string, paused: boolean) => client.admin.setPoolPaused(poolId, paused));

  async function set(poolId: string, paused: boolean) {
    const name = read.data?.pools.find((pool) => pool.poolId === poolId)?.name ?? poolId;
    setTarget(poolId);
    const committed = await send.perform(poolId, paused);
    if (!committed || committed.poolId !== poolId) return;
    publish([
      {
        id: `settlement-pause:${poolId}:${committed.paused}:${committed.pausedAt ?? crypto.randomUUID()}`,
        title: committed.paused ? 'Pool paused' : 'Pool resumed',
        detail: name,
        tone: 'success',
        destination: { kind: 'settlement', poolId },
      },
    ]);
    if (!live()) return;
    remember([committed], ++sequence.current);
  }

  const started = read.data?.started ?? 0;
  const pools = read.data?.pools.map((pool) => {
    const answer = answers[pool.poolId];
    return answer && started < answer.after ? { ...pool, paused: answer.paused, pausedAt: answer.pausedAt } : pool;
  });

  return {
    pools: { ...read, data: pools },
    readMonitoring,
    pausing: (poolId) => ({
      pending: send.pending,
      error: target === poolId ? send.error : undefined,
      set: (paused) => void set(poolId, paused),
    }),
  };
}
