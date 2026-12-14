import * as api from '@canton-dex/shared';
import type { Static, TSchema } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireCaller, type Caller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';

const swaps = () => import('./workflow.js');

export function registerSwapRoutes(app: FastifyInstance, db: Db) {
  const trader = { access: 'TRADER' } as const;
  const owner = { access: 'authenticated' } as const;
  const requests = '/v1/swap-requests';
  const request = requests + '/:requestId';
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
}
