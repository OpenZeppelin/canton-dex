import * as api from '@canton-dex/shared';
import type { Static, TSchema } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireCaller, type Caller } from '../iam/authentication.js';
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

  function get<S extends TSchema>(
    path: string,
    config: typeof owner | typeof trader,
    querystring: S,
    load: (caller: Caller, query: Static<S>) => Promise<unknown>,
  ) {
    app.get<{ Querystring: Static<S> }>(path, { config, schema: { querystring } }, (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return load(requireCaller(req), req.query);
    });
  }

  get('/v1/swaps/snapshot', trader, api.SwapSnapshotQuery, async (caller, { poolId }) =>
    (await swaps()).loadSwapSnapshot(db, caller, poolId),
  );
  get('/v1/swaps/authorization', trader, api.SwapSnapshotQuery, async (caller, { poolId }) =>
    (await swaps()).loadSwapAuthorization(db, caller, poolId),
  );
  get(requests + '/mine', owner, api.SwapListQuery, async (caller, query) =>
    (await swaps()).listOwnSwapRequests(db, caller, query),
  );
  get(leg, owner, api.SwapRecoveryQuery, async (caller, query) =>
    (await recovery()).loadSwapRecovery(db, caller, query),
  );
  get(leg + '/status', owner, api.SwapRecoveryQuery, async (caller, query) =>
    (await recovery()).loadSwapRecoveryStatus(db, caller, query),
  );

  app.get<{ Querystring: api.SwapListQuery }>(
    requests,
    { config: { access: 'OPERATOR' }, schema: { querystring: api.SwapListQuery } },
    async (req) => (await swaps()).listSwapRequests(services, requireCaller(req), req.query),
  );
  app.put<{ Params: api.LiquidityRequestPath; Body: api.SwapDispatch }>(
    request + '/dispatch',
    { config: trader, schema: { params, body: api.SwapDispatch } },
    async (req) => (await swaps()).claimSwapDispatch(db, requireCaller(req), req.params.requestId, req.body),
  );
  app.put<{ Params: api.LiquidityRequestPath; Body: api.SwapSnapPrepare }>(
    request + '/prepare',
    { config: trader, schema: { params, body: api.SwapSnapPrepare } },
    async (req) => (await swaps()).prepareSnapSwap(db, requireCaller(req), req.params.requestId, req.body),
  );
  type Status = { Params: api.LiquidityRequestPath; Querystring: api.SwapStatusQuery };
  app.get<Status>(request + '/status', { config: owner, schema: { params, querystring } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return (await swaps()).reconcileSwapRequest(db, requireCaller(req), req.params.requestId, req.query.grantCid);
  });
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
