import {
  LiquidityRequestPath,
  LiquidityRequestSubmission,
  SwapDispatch,
  SwapListQuery,
  SwapRecoveryQuery,
  SwapSnapshotQuery,
  SwapSnapPrepare,
  SwapStatusQuery,
} from '@canton-dex/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import type { PoolQueries } from '../venue/workflow.js';

function preHandler(_request: unknown, reply: FastifyReply, done: () => void) {
  reply.header('Cache-Control', 'no-store');
  done();
}

export function registerSwapRoutes(
  app: FastifyInstance,
  services: { db: Db } & Pick<PoolQueries, 'loadOperatorPools'>,
): void {
  const { db } = services;
  const swaps = () => import('./workflow.js');
  const recovery = () => import('./recovery.js');
  const trader = { access: 'TRADER' } as const;
  const user = { access: 'authenticated' } as const;
  app.get<{ Querystring: SwapSnapshotQuery }>(
    '/v1/swaps/snapshot',
    { config: trader, schema: { querystring: SwapSnapshotQuery }, preHandler },
    async (request) => {
      const [{ loadSwapSnapshot }, { swapLedger }] = await Promise.all([swaps(), import('./swap-ledger.js')]);
      return loadSwapSnapshot({ db, ledger: swapLedger }, requireCaller(request), request.query.poolId);
    },
  );
  app.get<{ Querystring: SwapSnapshotQuery }>(
    '/v1/swaps/authorization',
    { config: trader, schema: { querystring: SwapSnapshotQuery }, preHandler },
    async (request) => (await swaps()).loadSwapAuthorization(db, requireCaller(request), request.query.poolId),
  );
  app.put<{ Params: LiquidityRequestPath; Body: SwapDispatch }>(
    '/v1/swap-requests/:requestId/dispatch',
    { config: trader, schema: { params: LiquidityRequestPath, body: SwapDispatch } },
    async (request) =>
      (await swaps()).claimSwapDispatch(db, requireCaller(request), request.params.requestId, request.body),
  );
  app.put<{ Params: LiquidityRequestPath; Body: SwapSnapPrepare }>(
    '/v1/swap-requests/:requestId/prepare',
    { config: trader, schema: { params: LiquidityRequestPath, body: SwapSnapPrepare } },
    async (request) =>
      (await swaps()).prepareSnapSwap(db, requireCaller(request), request.params.requestId, request.body),
  );
  app.post<{ Params: LiquidityRequestPath; Querystring: SwapStatusQuery; Body: LiquidityRequestSubmission }>(
    '/v1/swap-requests/:requestId/submit',
    {
      config: trader,
      schema: { params: LiquidityRequestPath, querystring: SwapStatusQuery, body: LiquidityRequestSubmission },
    },
    async (request) =>
      (await swaps()).submitSnapSwap(
        db,
        requireCaller(request),
        request.params.requestId,
        request.query.grantCid,
        request.body,
      ),
  );
  app.get<{ Params: LiquidityRequestPath; Querystring: SwapStatusQuery }>(
    '/v1/swap-requests/:requestId/status',
    { config: user, schema: { params: LiquidityRequestPath, querystring: SwapStatusQuery }, preHandler },
    async (request) =>
      (await swaps()).reconcileSwapRequest(
        db,
        requireCaller(request),
        request.params.requestId,
        request.query.grantCid,
      ),
  );
  app.get<{ Querystring: SwapListQuery }>(
    '/v1/swap-requests/mine',
    { config: user, schema: { querystring: SwapListQuery }, preHandler },
    async (request) => (await swaps()).listOwnSwapRequests(db, requireCaller(request), request.query),
  );
  app.get<{ Querystring: SwapListQuery }>(
    '/v1/swap-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: SwapListQuery } },
    async (request) => (await swaps()).listSwapRequests(services, requireCaller(request), request.query),
  );
  app.get<{ Querystring: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery',
    { config: user, schema: { querystring: SwapRecoveryQuery }, preHandler },
    async (request) => (await recovery()).loadSwapRecovery(db, requireCaller(request), request.query),
  );
  app.get<{ Querystring: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery/status',
    { config: user, schema: { querystring: SwapRecoveryQuery }, preHandler },
    async (request) => (await recovery()).loadSwapRecoveryStatus(db, requireCaller(request), request.query),
  );
  app.post<{ Body: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery/prepare',
    { config: user, schema: { body: SwapRecoveryQuery } },
    async (request) => (await recovery()).prepareSwapRecovery(db, requireCaller(request), request.body),
  );
  app.post<{ Querystring: SwapRecoveryQuery; Body: LiquidityRequestSubmission }>(
    '/v1/swap-requests/recovery/submit',
    { config: user, schema: { querystring: SwapRecoveryQuery, body: LiquidityRequestSubmission } },
    async (request) => (await recovery()).submitSwapRecovery(db, requireCaller(request), request.query, request.body),
  );
}
