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
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import type { PoolQueries } from '../venue/workflow.js';

export function registerSwapRoutes(
  app: FastifyInstance,
  services: { db: Db } & Pick<PoolQueries, 'loadOperatorPools'>,
): void {
  const { db } = services;
  const loadSwaps = () => import('./workflow.js');
  const loadRecovery = () => import('./recovery.js');
  app.get<{ Querystring: SwapSnapshotQuery }>(
    '/v1/swaps/snapshot',
    { config: { access: 'TRADER' }, schema: { querystring: SwapSnapshotQuery } },
    async (request, reply) => {
      const [{ loadSwapSnapshot }, { swapLedger }] = await Promise.all([loadSwaps(), import('./swap-ledger.js')]);
      reply.header('Cache-Control', 'no-store');
      return loadSwapSnapshot({ db, ledger: swapLedger }, requireCaller(request), request.query.poolId);
    },
  );
  app.get<{ Querystring: SwapSnapshotQuery }>(
    '/v1/swaps/authorization',
    { config: { access: 'TRADER' }, schema: { querystring: SwapSnapshotQuery } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return (await loadSwaps()).loadSwapAuthorization(db, requireCaller(request), request.query.poolId);
    },
  );
  app.put<{ Params: LiquidityRequestPath; Body: SwapDispatch }>(
    '/v1/swap-requests/:requestId/dispatch',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: SwapDispatch } },
    async (request) =>
      (await loadSwaps()).claimSwapDispatch(db, requireCaller(request), request.params.requestId, request.body),
  );
  app.put<{ Params: LiquidityRequestPath; Body: SwapSnapPrepare }>(
    '/v1/swap-requests/:requestId/prepare',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: SwapSnapPrepare } },
    async (request) =>
      (await loadSwaps()).prepareSnapSwap(db, requireCaller(request), request.params.requestId, request.body),
  );
  app.post<{ Params: LiquidityRequestPath; Querystring: SwapStatusQuery; Body: LiquidityRequestSubmission }>(
    '/v1/swap-requests/:requestId/submit',
    {
      config: { access: 'TRADER' },
      schema: { params: LiquidityRequestPath, querystring: SwapStatusQuery, body: LiquidityRequestSubmission },
    },
    async (request) =>
      (await loadSwaps()).submitSnapSwap(
        db,
        requireCaller(request),
        request.params.requestId,
        request.query.grantCid,
        request.body,
      ),
  );
  app.get<{ Params: LiquidityRequestPath; Querystring: SwapStatusQuery }>(
    '/v1/swap-requests/:requestId/status',
    { config: { access: 'authenticated' }, schema: { params: LiquidityRequestPath, querystring: SwapStatusQuery } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return (await loadSwaps()).reconcileSwapRequest(
        db,
        requireCaller(request),
        request.params.requestId,
        request.query.grantCid,
      );
    },
  );
  app.get<{ Querystring: SwapListQuery }>(
    '/v1/swap-requests/mine',
    { config: { access: 'authenticated' }, schema: { querystring: SwapListQuery } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return (await loadSwaps()).listOwnSwapRequests(db, requireCaller(request), request.query);
    },
  );
  app.get<{ Querystring: SwapListQuery }>(
    '/v1/swap-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: SwapListQuery } },
    async (request) => (await loadSwaps()).listSwapRequests(services, requireCaller(request), request.query),
  );
  app.get<{ Querystring: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery',
    { config: { access: 'authenticated' }, schema: { querystring: SwapRecoveryQuery } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return (await loadRecovery()).loadSwapRecovery(db, requireCaller(request), request.query);
    },
  );
  app.get<{ Querystring: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery/status',
    { config: { access: 'authenticated' }, schema: { querystring: SwapRecoveryQuery } },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      return (await loadRecovery()).loadSwapRecoveryStatus(db, requireCaller(request), request.query);
    },
  );
  app.post<{ Body: SwapRecoveryQuery }>(
    '/v1/swap-requests/recovery/prepare',
    { config: { access: 'authenticated' }, schema: { body: SwapRecoveryQuery } },
    async (request) => {
      const { prepareSwapRecovery } = await loadRecovery();
      return prepareSwapRecovery(db, requireCaller(request), request.body);
    },
  );
  app.post<{ Querystring: SwapRecoveryQuery; Body: LiquidityRequestSubmission }>(
    '/v1/swap-requests/recovery/submit',
    {
      config: { access: 'authenticated' },
      schema: { querystring: SwapRecoveryQuery, body: LiquidityRequestSubmission },
    },
    async (request) => {
      const { submitSwapRecovery } = await loadRecovery();
      return submitSwapRecovery(db, requireCaller(request), request.query, request.body);
    },
  );
}
