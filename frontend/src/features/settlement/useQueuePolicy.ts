import { useEffect, useRef, useState } from 'react';
import { useNotificationPublish } from '../../app/notifications';
import { useDexClient } from '../../app/runtime';
import { useAsync, useLive, type AsyncResult } from '../../app/useAsync';
import { errorCode, type SettlementPolicy, type UpdateSettlementPolicy } from '../../lib/api/types';
import { FAMILIES, familyInfo, policyOf, type Family } from './queueRows';

interface QueueState {
  pending: boolean;
  error?: Error;
  /** The version used by the save that conflicted. */
  conflictVersion?: number;
  confirmed?: SettlementPolicy;
  /** The runtime limit is read separately because it does not advance the policy version. */
  maxBatchSize?: number;
}

export interface QueuePolicy {
  /** Every queue's newest confirmed settings. */
  policies: readonly SettlementPolicy[];
  /** The newest confirmed settings of the queue on screen, with the state of this screen's own read. */
  current: AsyncResult<SettlementPolicy>;
  /** A save of the queue on screen is waiting for its answer. */
  saving: boolean;
  /** Why the venue refused the last save of the queue on screen. */
  error: Error | undefined;
  save: (input: UpdateSettlementPolicy) => void;
  /** Clears the refusal and reads the queue again, as after a conflict. */
  reread: () => void;
}

export interface PoolQueuePolicies extends QueuePolicy {
  anySaving: boolean;
  forFamily: (family: Family) => QueuePolicy;
}

/**
 * The newest settings the venue confirmed for one queue of one pool. A
 * queue's version only rises, so the highest version is the current one.
 */
function newest(
  confirmed: readonly (SettlementPolicy | undefined)[],
  poolId: string,
  type: Family,
): SettlementPolicy | undefined {
  let best: SettlementPolicy | undefined;
  for (const policy of confirmed) {
    if (policy?.poolId !== poolId || policy.type !== type) continue;
    if (best === undefined || policy.version > best.version) best = policy;
  }
  return best;
}

/**
 * Every queue's settings in one pool, and the saves made to them.
 *
 * Keep confirmed reads and saves across queue switches. The newest policy
 * governs both the settings display and preview validation, even when
 * monitoring is behind. Pending saves and errors belong to their own queue.
 */
export function useQueuePolicy(
  poolId: string,
  poolName: string,
  family: Family,
  /** Monitoring's latest observation of every queue's settings. */
  observed: readonly SettlementPolicy[] | undefined,
  onSaved: () => void,
): PoolQueuePolicies {
  const client = useDexClient();
  const publish = useNotificationPublish();
  const live = useLive();
  const [queues, setQueues] = useState<Partial<Record<Family, QueueState>>>({});
  const notify = useRef(onSaved);
  notify.current = onSaved;

  useEffect(() => {
    if (!observed) return;
    setQueues((all) => {
      let next = all;
      for (const policy of observed) {
        const slot = all[policy.type];
        if (policy.poolId !== poolId || (slot?.confirmed && policy.version < slot.confirmed.version)) continue;
        const confirmed = newest([slot?.confirmed, policy], poolId, policy.type);
        if (slot !== undefined && slot.confirmed === confirmed && slot.maxBatchSize === policy.maxBatchSize) continue;
        next = {
          ...next,
          [policy.type]: {
            pending: false,
            ...slot,
            confirmed,
            maxBatchSize: policy.maxBatchSize,
          },
        };
      }
      return next;
    });
  }, [observed, poolId]);

  useEffect(() => {
    setQueues((all) => {
      let next = all;
      for (const { type } of FAMILIES) {
        const slot = all[type];
        if (slot?.conflictVersion === undefined) continue;
        const confirmed = newest([policyOf(observed, type), slot.confirmed], poolId, type);
        if (confirmed === undefined || confirmed.version <= slot.conflictVersion) continue;
        next = {
          ...next,
          [type]: {
            ...slot,
            confirmed,
            error: undefined,
            conflictVersion: undefined,
          },
        };
      }
      return next;
    });
  }, [observed, poolId, queues]);

  function update(queue: Family, next: Partial<QueueState>) {
    setQueues((all) => {
      const slot = all[queue];
      const confirmed = newest([slot?.confirmed, next.confirmed], poolId, queue);
      const acceptsLimit =
        next.confirmed?.poolId === poolId &&
        next.confirmed.type === queue &&
        next.confirmed.version === confirmed?.version;
      return {
        ...all,
        [queue]: {
          pending: false,
          ...slot,
          ...next,
          confirmed,
          maxBatchSize: acceptsLimit ? next.confirmed?.maxBatchSize : slot?.maxBatchSize,
        },
      };
    });
  }

  const read = useAsync(
    async (signal) => {
      const confirmed = await client.admin.settlements.policy(poolId, family, {
        signal,
      });
      if (!signal.aborted) update(family, { confirmed });
      return confirmed;
    },
    [client, poolId, family],
  );

  async function save(queue: Family, input: UpdateSettlementPolicy) {
    update(queue, {
      pending: true,
      error: undefined,
      conflictVersion: undefined,
    });
    try {
      const confirmed = await client.admin.settlements.updatePolicy(poolId, queue, input);
      if (confirmed.poolId === poolId && confirmed.type === queue) {
        publish([
          {
            id: `settlement-policy:${poolId}:${queue}:${confirmed.version}`,
            title: 'Settings saved',
            detail: `${poolName} · ${familyInfo(queue).title}`,
            tone: 'success',
            destination: { kind: 'settlement', poolId },
          },
        ]);
      }
      if (!live()) return;
      update(queue, { pending: false, confirmed });
      notify.current();
    } catch (cause) {
      if (!live()) return;
      update(queue, {
        pending: false,
        error: cause instanceof Error ? cause : new Error(String(cause)),
        conflictVersion: errorCode(cause) === 'CONFLICT' ? input.expectedVersion : undefined,
      });
    }
  }

  const policies = FAMILIES.map(({ type }) => {
    const confirmed = newest([policyOf(observed, type), queues[type]?.confirmed], poolId, type);
    return (
      confirmed && {
        ...confirmed,
        maxBatchSize:
          queues[type]?.confirmed?.version === confirmed.version
            ? (queues[type]?.maxBatchSize ?? confirmed.maxBatchSize)
            : confirmed.maxBatchSize,
      }
    );
  }).filter((policy) => policy !== undefined);
  function forFamily(type: Family): QueuePolicy {
    const slot = queues[type];
    const data = policyOf(policies, type);
    const reread = () => {
      update(type, { error: undefined, conflictVersion: undefined });
      if (type === family) read.reload();
      else notify.current();
    };
    return {
      policies,
      current:
        type === family
          ? { ...read, data }
          : {
              data,
              error: undefined,
              loading: data === undefined,
              reload: reread,
            },
      saving: slot?.pending ?? false,
      error: slot?.error,
      save: (input) => void save(type, input),
      reread,
    };
  }

  return {
    ...forFamily(family),
    anySaving: Object.values(queues).some((queue) => queue.pending),
    forFamily,
  };
}
