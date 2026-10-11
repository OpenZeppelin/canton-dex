/**
 * Serves the trader's stored swap, deposit and withdrawal requests.
 *
 * @remarks
 * History is read from PostgreSQL, newest first. The type filter defaults to swaps; `type=all`
 * returns a single page across swaps, deposits and withdrawals. The combined history can omit
 * terminal outcomes and unsubmitted requests past their settlement deadline with `unfinished=true`.
 * Callers can also filter by status.
 *
 * @packageDocumentation
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireRole, type Account } from '../iam/accounts.js';
import { requireCaller } from '../iam/authentication.js';
import { LIQUIDITY_STATUSES } from '../liquidity/model.js';
import type { LiquidityWorkflow } from '../liquidity/workflow.js';
import type { WalletRequestStore } from '../operations/requests.js';
import { liquidityView, swapView, type WalletRequest } from '../operations/wallet-model.js';
import { CodedFailure, InvalidRequest } from '../platform/errors.js';
import { sendJson } from '../platform/problems.js';
import { bool, parseInt32, pathUuid, queryParam, requirePageSize } from '../platform/request.js';
import { liquidityRequest, requestId, swapRequest, type QueueRequest } from '../settlements/model.js';
import { SWAP_STATUSES, type Before } from '../swaps/model.js';
import type { SwapWorkflow } from '../swaps/workflow.js';

const DEFAULT_LIMIT = '50';

export interface ActivitySources {
  readonly swaps: SwapWorkflow;
  readonly liquidity: LiquidityWorkflow;
  readonly history: Pick<WalletRequestStore, 'ownedFrom' | 'history'>;
}

export interface AllActivity {
  readonly items: readonly QueueRequest[];
  readonly nextCursor: string | null;
}

function activityView(request: WalletRequest): QueueRequest {
  return request.family === 'swap' ? swapRequest(swapView(request)) : liquidityRequest(liquidityView(request));
}

/**
 * Returns swap and liquidity requests in one page. The cursor is `<type>:<requestId>` of the
 * last item; the next page starts before that item's creation time and ID.
 */
async function allActivity(
  sources: ActivitySources,
  caller: Account,
  limit: number,
  cursor: string | null,
  status: string | null,
  unfinished: boolean,
): Promise<AllActivity> {
  requirePageSize(limit);
  if (status !== null && ![...SWAP_STATUSES, ...LIQUIDITY_STATUSES].some((name) => name === status)) {
    throw new InvalidRequest('Unknown status');
  }
  let before: Before | null = null;
  if (cursor !== null) {
    const separator = cursor.indexOf(':');
    if (separator < 0) throw new InvalidRequest('Invalid activity cursor');
    const type = cursor.slice(0, separator);
    const id = pathUuid(cursor.slice(separator + 1));
    if (type === 'swap') {
      before = { createdAt: (await sources.history.ownedFrom(['swap'], id, caller)).createdAt, id };
    } else {
      const prior = await sources.history.ownedFrom(['deposit', 'withdraw'], id, caller);
      if (type !== prior.family) throw new CodedFailure(400, 'INVALID_ACTIVITY_CURSOR', 'Invalid activity cursor');
      before = { createdAt: prior.createdAt, id };
    }
  }
  const page = await sources.history.history(
    caller,
    ['swap', 'deposit', 'withdraw'],
    limit,
    before,
    status,
    unfinished,
  );
  const items = page.items.map(activityView);
  const last = items.at(-1);
  return { items, nextCursor: page.nextCursor !== null && last ? `${last.type}:${requestId(last)}` : null };
}

/** GET /v1/activity: one kind's history, or every kind with `type=all`. */
export function registerActivityRoutes(
  app: FastifyInstance,
  activitySources: (request: FastifyRequest) => ActivitySources,
): void {
  app.get('/v1/activity', async (request, reply) => {
    const sources = activitySources(request);
    const caller = requireCaller(request).account;
    requireRole(caller, 'TRADER');
    const type = queryParam(request, 'type') ?? 'swap';
    const limit = parseInt32(queryParam(request, 'limit') ?? DEFAULT_LIMIT);
    const cursor = queryParam(request, 'cursor');
    const status = queryParam(request, 'status');
    const unfinished = bool(queryParam(request, 'unfinished')) ?? false;
    if (unfinished && type !== 'all') throw new InvalidRequest('Unfinished requests require type=all');
    switch (type) {
      case 'swap':
        return sendJson(reply, 200, await sources.swaps.activity(caller, limit, cursor, status));
      case 'deposit':
        return sendJson(reply, 200, await sources.liquidity.activity(caller, 'DEPOSIT', limit, cursor, status));
      case 'withdraw':
        return sendJson(reply, 200, await sources.liquidity.activity(caller, 'WITHDRAW', limit, cursor, status));
      case 'all':
        return sendJson(reply, 200, await allActivity(sources, caller, limit, cursor, status, unfinished));
      default:
        throw new InvalidRequest('Unknown activity type');
    }
  });
}
