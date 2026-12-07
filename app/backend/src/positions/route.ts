import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { listPositions, type PositionServices } from './workflow.js';

/** Serves the trader's positions at /v1/positions. */
export function registerPositionRoutes(app: FastifyInstance, services: PositionServices): void {
  app.get('/v1/positions', { config: { access: 'TRADER' } }, (request) =>
    listPositions(services, requireCaller(request)),
  );
}
