import { PoolReference } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { listPools, pausePool, resumePool, type VenueServices } from './workflow.js';

const operator = { access: 'OPERATOR' } as const;

/** Serves the signed-in caller's pool list at /v1/pools, and the operator's pause and resume of a pool. */
export function registerVenueRoutes(app: FastifyInstance, services: VenueServices): void {
  app.get('/v1/pools', { config: { access: 'authenticated' } }, (request) =>
    listPools(services, requireCaller(request)),
  );

  app.post<{ Body: PoolReference }>(
    '/v1/admin/pools/pause',
    { config: operator, schema: { body: PoolReference } },
    (request) => pausePool(services, requireCaller(request), request.body.poolId),
  );

  app.post<{ Body: PoolReference }>(
    '/v1/admin/pools/resume',
    { config: operator, schema: { body: PoolReference } },
    (request) => resumePool(services, requireCaller(request), request.body.poolId),
  );
}
