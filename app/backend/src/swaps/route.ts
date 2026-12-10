import { SwapSnapshotQuery } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { Db } from '../platform/database.js';
import { loadSwapSnapshot } from './workflow.js';

export function registerSwapRoutes(app: FastifyInstance, db: Db): void {
  app.get<{ Querystring: SwapSnapshotQuery }>(
    '/v1/swaps/snapshot',
    { config: { access: 'TRADER' }, schema: { querystring: SwapSnapshotQuery } },
    async (request, reply) => {
      const { swapLedger } = await import('./swap-ledger.js');
      reply.header('Cache-Control', 'no-store');
      return loadSwapSnapshot({ db, ledger: swapLedger }, requireCaller(request), request.query.poolId);
    },
  );
}
