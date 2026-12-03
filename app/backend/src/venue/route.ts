import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { listPools, type PoolQueries } from './workflow.js';

/** Serves the signed-in caller's pool list at /v1/pools. */
export function registerVenueRoutes(app: FastifyInstance, pools: PoolQueries): void {
  app.get('/v1/pools', { config: { access: 'authenticated' } }, (request) => listPools(requireCaller(request), pools));
}
