import type { FastifyInstance } from 'fastify';
import type { Db } from '../platform/database.js';
import { requireCaller } from './authentication.js';
import { accountProfile } from './store.js';

/** Serves the caller's DEX profile at /v1/me, including the Canton party ID when linked. */
export function registerIamRoutes(app: FastifyInstance, db: Db): void {
  app.get('/v1/me', { config: { access: 'authenticated' } }, (request) =>
    accountProfile(db, requireCaller(request).account.id),
  );
}
