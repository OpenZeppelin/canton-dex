/** Authenticated pool aggregates, without the trader details in the source journal. */
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { sendJson } from '../platform/problems.js';
import { parseInt32, queryParam } from '../platform/request.js';
import type { MarketWorkflow } from './workflow.js';

const DEFAULT_HISTORY_LIMIT = 50;

export function registerMarketRoutes(app: FastifyInstance, workflow: MarketWorkflow): void {
  app.get<{ Params: { poolId: string } }>('/v1/pools/:poolId/market', async (request, reply) => {
    requireCaller(request);
    return sendJson(reply, 200, await workflow.summary(request.params.poolId));
  });
  app.get<{ Params: { poolId: string } }>('/v1/pools/:poolId/market/history', async (request, reply) => {
    requireCaller(request);
    const before = queryParam(request, 'before');
    const limit = parseInt32(queryParam(request, 'limit') ?? String(DEFAULT_HISTORY_LIMIT));
    return sendJson(reply, 200, await workflow.history(request.params.poolId, before, limit));
  });
  app.get<{ Params: { poolId: string } }>('/v1/pools/:poolId/market/sparkline', async (request, reply) => {
    requireCaller(request);
    return sendJson(reply, 200, await workflow.sparkline(request.params.poolId));
  });
  app.get<{ Params: { poolId: string } }>('/v1/pools/:poolId/market/preview', async (request, reply) => {
    requireCaller(request);
    return sendJson(reply, 200, await workflow.preview(request.params.poolId));
  });
}
