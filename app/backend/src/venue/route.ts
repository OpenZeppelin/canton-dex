import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { OperatorPools } from './pools.js';
import { listPools } from './workflow.js';

/** Serves the signed-in caller's pool list at /v1/pools. */
export function registerVenueRoutes(app: FastifyInstance, loadOperatorPools: OperatorPools): void {
  app.get('/v1/pools', { config: { access: 'authenticated' } }, (request) =>
    listPools(requireCaller(request), loadOperatorPools),
  );
}
