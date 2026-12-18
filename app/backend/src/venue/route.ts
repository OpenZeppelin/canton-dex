import {
  LiquidityRequestPath,
  PoolProposalDecision,
  PoolProposalTerms,
  PoolReference,
  SeedRecovery,
} from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import {
  acceptPoolProposal,
  authorizePoolProposal,
  listPoolProposalReviews,
  listPoolProposals,
  listPoolSeeds,
  listPools,
  loadPoolProposalOptions,
  pausePool,
  recoverPoolSeed,
  rejectPoolProposal,
  resumePool,
  reviewPoolProposal,
  withdrawPoolProposal,
  type VenueServices,
} from './workflow.js';

const operator = { access: 'OPERATOR' } as const;

/** Serves the signed-in caller's pool list at /v1/pools, and the operator's pause and resume of a pool. */
export function registerVenueRoutes(app: FastifyInstance, services: VenueServices): void {
  const proposals = '/v1/admin/pool-proposals';
  app.get(`${proposals}/options`, { config: operator }, (request) =>
    loadPoolProposalOptions(services.db, requireCaller(request)),
  );
  app.get(proposals, { config: operator }, (request) => listPoolProposals(services.db, requireCaller(request)));
  app.get(`${proposals}/seeds`, { config: operator }, (request) => listPoolSeeds(services.db, requireCaller(request)));
  app.post<{ Params: LiquidityRequestPath; Body: SeedRecovery }>(
    `${proposals}/:requestId/recovery`,
    { config: operator, schema: { params: LiquidityRequestPath, body: SeedRecovery } },
    (request) => recoverPoolSeed(services.db, requireCaller(request), request.params.requestId, request.body),
  );
  app.post<{ Params: LiquidityRequestPath }>(
    `${proposals}/:requestId/withdraw`,
    { config: operator, schema: { params: LiquidityRequestPath } },
    (request) => withdrawPoolProposal(services.db, requireCaller(request), request.params.requestId),
  );
  const proposalOptions = { config: operator, schema: { params: LiquidityRequestPath, body: PoolProposalTerms } };
  app.post<{ Params: LiquidityRequestPath; Body: PoolProposalTerms }>(
    `${proposals}/:requestId/review`,
    proposalOptions,
    (request) => reviewPoolProposal(services.db, requireCaller(request), request.params.requestId, request.body),
  );
  app.put<{ Params: LiquidityRequestPath; Body: PoolProposalTerms }>(
    `${proposals}/:requestId/authorization`,
    proposalOptions,
    (request) => authorizePoolProposal(services.db, requireCaller(request), request.params.requestId, request.body),
  );

  const governance = '/v1/governance/pool-proposals';
  const config = { access: 'DVV' } as const;
  app.get(governance, { config }, (request) => listPoolProposalReviews(services.db, requireCaller(request)));
  app.post<{ Body: PoolProposalDecision }>(
    `${governance}/accept`,
    { config, schema: { body: PoolProposalDecision } },
    (request) => acceptPoolProposal(services.db, requireCaller(request), request.body),
  );
  app.post<{ Body: PoolProposalDecision }>(
    `${governance}/reject`,
    { config, schema: { body: PoolProposalDecision } },
    (request) => rejectPoolProposal(services.db, requireCaller(request), request.body),
  );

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
