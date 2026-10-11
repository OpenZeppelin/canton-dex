import type { RequestType } from '../../../types/activity.js';
import type { RequestOptions } from '../../../types/common.js';
import type {
  RunSettlementInput,
  Settlement,
  SettlementHistory,
  SettlementHistoryQuery,
  SettlementMonitoring,
  SettlementPolicy,
  SettlementPreview,
  SettlementQueueFilter,
  SettlementRequest,
  SettlementRequestRef,
  UpdateSettlementPolicy,
} from '../../../types/settlement.js';
import { get, post, segment, type Send } from '../../../core/http.js';

/**
 * Operator controls for pool settlement queues.
 *
 * Each pool has separate swap, deposit and withdrawal policies and runs one
 * batch at a time. Batch reads are restricted to pools operated by the caller.
 */
export interface SettlementsApi {
  /**
   * One pool's queued requests, grouped by request type and ordered by arrival
   * within each type. `status` selects the part described by
   * `SettlementQueueFilter`; the route defaults to `READY`.
   */
  requests(poolId: string, status?: SettlementQueueFilter, options?: RequestOptions): Promise<SettlementRequest[]>;
  /**
   * Holds one request back from batches, or returns it to the tail of its queue.
   *
   * The backend stores the hold. Allocations stay locked and the original
   * deadline remains in effect. Only a ready or blocked request with an unexpired
   * deadline can change, and the pool must have no batch in flight. Repeating
   * the stored value is accepted under those same conditions.
   */
  setDeferred(
    poolId: string,
    request: SettlementRequestRef,
    deferred: boolean,
    options?: RequestOptions,
  ): Promise<void>;
  /**
   * Previews one queue's next batch against the pool's current state.
   *
   * Reserves no requests and submits no settlement. `retryOf` selects the
   * remaining eligible members of a rejected or cancelled batch. If the backend
   * cannot compute the preview, the call fails.
   */
  preview(poolId: string, type: RequestType, retryOf?: string, options?: RequestOptions): Promise<SettlementPreview>;
  /**
   * Previews one queued request as a batch of one.
   *
   * The request can be selected ahead of earlier requests and is checked under
   * its queue's policy. A deferred or expired request causes a conflict; a
   * request that fails settlement checks appears as blocked in the preview.
   */
  previewRequest(poolId: string, request: SettlementRequestRef, options?: RequestOptions): Promise<SettlementPreview>;
  /**
   * The latest 100 batches, newest first, for one pool or all caller-operated
   * pools when no pool is named.
   */
  list(poolId?: string, options?: RequestOptions): Promise<Settlement[]>;
  /**
   * One page of a pool's batches, newest first.
   *
   * The backend applies `type` and `status` before pagination.
   */
  history(poolId: string, query?: SettlementHistoryQuery, options?: RequestOptions): Promise<SettlementHistory>;
  /**
   * One batch, with its membership and its per-request fills.
   *
   * A manual batch's id is its idempotency key. After a lost reply, use that key
   * to check the batch's status. A not-found response can also mean the batch
   * belongs to a pool the caller does not operate.
   */
  get(settlementId: string, options?: RequestOptions): Promise<Settlement>;
  /**
   * Starts a batch from the next eligible queue prefix, up to that queue's
   * configured size, or from the exact `selection` returned by a preview.
   *
   * Default selection preserves FIFO order within the chosen queue and can
   * settle fewer requests than the target. An individual-request selection can
   * bypass earlier requests. Reusing `idempotencyKey` with the same pool and
   * selection returns the existing batch; a different intent causes a conflict.
   * After a lost reply, reuse the original key, pool and selection.
   */
  run(poolId: string, input: RunSettlementInput, options?: RequestOptions): Promise<Settlement>;
  /**
   * Reads one queue's stored batching settings.
   *
   * Settings persist across restarts and apply only to this queue of this pool.
   */
  policy(poolId: string, type: RequestType, options?: RequestOptions): Promise<SettlementPolicy>;
  /**
   * Saves one queue's settings and returns the committed policy.
   *
   * `expectedVersion` must be the version the caller last read for this queue.
   * A stale version causes a conflict and leaves the policy unchanged. Other
   * queues retain their settings and versions.
   */
  updatePolicy(
    poolId: string,
    type: RequestType,
    input: UpdateSettlementPolicy,
    options?: RequestOptions,
  ): Promise<SettlementPolicy>;
  /**
   * One pool's queue counts, first blocked request, active batch and ledger snapshot.
   *
   * Queue data comes from the database. The ledger snapshot records its own
   * observation time and offset; if that read fails, the call fails.
   */
  monitoring(poolId: string, options?: RequestOptions): Promise<SettlementMonitoring>;
}

function previewPath(poolId: string): string {
  return `/v1/admin/pools/${segment(poolId)}/settlement-preview`;
}

function policyPath(poolId: string, type: RequestType): string {
  return `/v1/admin/pools/${segment(poolId)}/settlement-policy/${segment(type)}`;
}

export function createSettlementsApi(send: Send): SettlementsApi {
  return {
    requests: async (poolId, status, options) =>
      get(send, '/v1/admin/settlement-requests', options, { poolId, status }),
    setDeferred: async (poolId, request, deferred, options) => {
      await send(
        {
          method: 'PUT',
          path: `/v1/admin/pools/${segment(poolId)}/settlement-requests/${segment(request.type)}/${segment(request.requestId)}/deferred`,
          body: { deferred },
          empty: true,
        },
        options,
      );
    },
    preview: async (poolId, type, retryOf, options) => get(send, previewPath(poolId), options, { type, retryOf }),
    previewRequest: async (poolId, request, options) =>
      get(send, previewPath(poolId), options, { type: request.type, requestId: request.requestId }),
    list: async (poolId, options) => get(send, '/v1/admin/settlements', options, { poolId }),
    history: async (poolId, query = {}, options) =>
      get(send, `/v1/admin/pools/${segment(poolId)}/settlement-history`, options, {
        type: query.type,
        status: query.status,
        before: query.before,
        limit: query.limit,
      }),
    get: async (settlementId, options) => get(send, `/v1/admin/settlements/${segment(settlementId)}`, options),
    run: async (poolId, input, options) => post(send, `/v1/admin/pools/${segment(poolId)}/settlements`, input, options),
    policy: async (poolId, type, options) => get(send, policyPath(poolId, type), options),
    updatePolicy: async (poolId, type, input, options) =>
      send({ method: 'PUT', path: policyPath(poolId, type), body: input }, options),
    monitoring: async (poolId, options) => get(send, '/v1/admin/monitoring', options, { poolId }),
  };
}
