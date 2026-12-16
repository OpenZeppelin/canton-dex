import * as api from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import type { PoolQueries } from '../venue/workflow.js';

const swaps = () => import('./workflow.js');
const recovery = () => import('./recovery.js');

export function registerSwapRoutes(
  app: FastifyInstance,
  services: { db: Db } & Pick<PoolQueries, 'loadOperatorPools'>,
) {
  const { db } = services;
  const trader = { access: 'TRADER' } as const;
  const owner = { access: 'authenticated' } as const;
  const requests = '/v1/swap-requests';
  const request = requests + '/:requestId';
  const leg = requests + '/recovery';
  const params = api.LiquidityRequestPath;
  const body = api.LiquidityRequestSubmission;
  const querystring = api.SwapStatusQuery;

  const snapshot = { config: trader, schema: { querystring: api.SwapSnapshotQuery } };
  app.get<{ Querystring: api.SwapSnapshotQuery }>('/v1/swaps/snapshot', snapshot, async (req) =>
    (await swaps()).loadSwapSnapshot(db, requireCaller(req), req.query.poolId),
  );
  app.get<{ Querystring: api.SwapSnapshotQuery }>('/v1/swaps/authorization', snapshot, async (req) =>
    (await swaps()).loadSwapAuthorization(db, requireCaller(req), req.query.poolId),
  );
  app.get<{ Querystring: api.SwapListQuery }>(
    requests + '/mine',
    { config: owner, schema: { querystring: api.SwapListQuery } },
    async (req) => (await swaps()).listOwnSwapRequests(db, requireCaller(req), req.query),
  );
  app.get<{ Querystring: api.SwapRecoveryQuery }>(
    leg,
    { config: owner, schema: { querystring: api.SwapRecoveryQuery } },
    async (req) => (await recovery()).loadSwapRecovery(db, requireCaller(req), req.query),
  );

  app.get<{ Querystring: api.SwapListQuery }>(
    requests,
    { config: { access: 'OPERATOR' }, schema: { querystring: api.SwapListQuery } },
    async (req) => (await swaps()).listSwapRequests(services, requireCaller(req), req.query),
  );
  app.put<{ Params: api.LiquidityRequestPath; Body: api.SwapSnapPrepare }>(
    request + '/prepare',
    { config: trader, schema: { params, body: api.SwapSnapPrepare } },
    async (req) => (await swaps()).prepareSnapSwap(db, requireCaller(req), req.params.requestId, req.body),
  );
  type Status = { Params: api.LiquidityRequestPath; Querystring: api.SwapStatusQuery };
  app.get<Status>(request + '/status', { config: owner, schema: { params, querystring } }, async (req) =>
    (await swaps()).reconcileSwapRequest(db, requireCaller(req), req.params.requestId, req.query),
  );
  app.post<Status & { Body: api.LiquidityRequestSubmission }>(
    request + '/submit',
    { config: trader, schema: { params, querystring, body } },
    async (req) =>
      (await swaps()).submitSnapSwap(db, requireCaller(req), req.params.requestId, req.query.grantCid, req.body),
  );
  app.post<{ Body: api.SwapRecoveryQuery }>(
    leg + '/prepare',
    { config: owner, schema: { body: api.SwapRecoveryQuery } },
    async (req) => (await recovery()).prepareSwapRecovery(db, requireCaller(req), req.body),
  );
  app.post<{ Querystring: api.SwapRecoveryQuery; Body: api.LiquidityRequestSubmission }>(
    leg + '/submit',
    { config: owner, schema: { querystring: api.SwapRecoveryQuery, body } },
    async (req) => (await recovery()).submitSwapRecovery(db, requireCaller(req), req.query, req.body),
  );
}
