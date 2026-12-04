import type { Profile } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../platform/database.js';
import { requireCaller } from './authentication.js';
import { loadAccountParty } from './store.js';

/** Serves the caller's DEX profile at /v1/me, including the verified party's ID, if any. */
export function registerIamRoutes(app: FastifyInstance, db: Db): void {
  app.get('/v1/me', { config: { access: 'authenticated' } }, async (request): Promise<Profile> => {
    const { account } = requireCaller(request);
    return {
      accountId: account.id,
      displayName: account.displayName,
      role: account.role,
      partyId: await loadAccountParty(db, account.id),
    };
  });
}
