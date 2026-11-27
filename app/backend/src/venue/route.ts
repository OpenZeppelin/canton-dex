import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { OperatorPools } from './pools.js';

export function registerVenueRoutes(app: FastifyInstance, operatorPools: OperatorPools): void {
  /** Lists pools the operator may approve. Traders receive an empty list. */
  app.get('/v1/pools', { config: { access: 'authenticated' } }, async (request) => {
    const caller = requireCaller(request);
    return caller.account.role === 'OPERATOR' ? ((await operatorPools(caller)) ?? []) : [];
  });
}
