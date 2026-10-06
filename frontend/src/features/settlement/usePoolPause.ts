import { useRef, useState } from 'react';
import { useNotificationPublish } from '../../app/notifications';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import type { PoolDetail, PoolPause } from '../../lib/api/types';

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
}

/** One catalogue read, numbered when it started. */
interface Read {
  started: number;
  pools: PoolDetail[];
}

/** A committed change. It replaces the pause of every read numbered below `after`. */
interface Answer extends PoolPause {
  after: number;
}

/**
 * The venue's pools as an operator reads them, and the pauses this screen sends.
 *
 * Every read takes a number when it starts, and every committed change raises
 * the number. A read that started before an answer cannot have seen that
 * change, so the answer replaces its pause. A read that started after the
 * answer replaces the answer, whoever changed the pool since.
 */
export function usePoolPause(): OperatorPools {
  const client = useDexClient();
  const publish = useNotificationPublish();
  const live = useLive();
  const sequence = useRef(0);
  const [answers, setAnswers] = useState<Readonly<Record<string, Answer>>>({});
  const [target, setTarget] = useState<string>();
  const read = useAsync(
    async (signal): Promise<Read> => {
      const started = sequence.current;
      return { started, pools: await client.admin.listPools({ signal }) };
    },
    [client],
    { pollWhile: () => true },
  );
  const send = useAction((poolId: string, paused: boolean) =>
    client.admin.setPoolPaused(poolId, paused),
  );

  async function set(poolId: string, paused: boolean) {
    const name = read.data?.pools.find((pool) => pool.poolId === poolId)?.name ?? poolId;
    setTarget(poolId);
    const committed = await send.perform(poolId, paused);
    if (!committed || committed.poolId !== poolId) return;
    publish([{
      id: `settlement-pause:${poolId}:${committed.paused}:${committed.pausedAt ?? crypto.randomUUID()}`,
      title: committed.paused ? 'Pool paused' : 'Pool resumed',
      detail: name,
      tone: 'success',
      destination: 'operator-settlement',
    }]);
    if (!live()) return;
    sequence.current += 1;
    const answer = { paused: committed.paused, pausedAt: committed.pausedAt, after: sequence.current };
    setAnswers((all) => ({ ...all, [poolId]: answer }));
  }

  const started = read.data?.started ?? 0;
  const pools = read.data?.pools.map((pool) => {
    const answer = answers[pool.poolId];
    return answer && started < answer.after
      ? { ...pool, paused: answer.paused, pausedAt: answer.pausedAt }
      : pool;
  });

  return {
    pools: { ...read, data: pools },
    pausing: (poolId) => ({
      pending: send.pending,
      error: target === poolId ? send.error : undefined,
      set: (paused) => void set(poolId, paused),
    }),
  };
}
