import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { sendJson } from '../platform/problems.js';
import { pathUuid, readJsonObject } from '../platform/request.js';
import { createProposal, poolDecision, poolPaused } from './requests.js';
import type { PoolAuthorityWorkflow } from './authority.js';
import type { PoolWorkflow } from './workflow.js';

interface ProposalParams {
  readonly proposalId: string;
}

interface PoolParams {
  readonly poolId: string;
}

export function registerPoolAuthorityRoutes(app: FastifyInstance, authority: PoolAuthorityWorkflow): void {
  app.get('/v1/governance/pool-proposals/options', async (request, reply) =>
    sendJson(reply, 200, await authority.options(requireCaller(request).account)),
  );

  app.get('/v1/governance/pool-proposals', async (request, reply) =>
    sendJson(reply, 200, await authority.proposals(requireCaller(request).account)),
  );

  app.post<{ Params: ProposalParams }>('/v1/governance/pool-proposals/:proposalId/decide', async (request, reply) => {
    const result = await authority.decide(
      requireCaller(request).account,
      pathUuid(request.params.proposalId),
      poolDecision(readJsonObject(request)),
    );
    return sendJson(reply, result.pending ? 202 : 200, result.proposal);
  });
}

/** Registers operator proposal and catalog controls, plus authenticated pool detail reads. */
export function registerPoolRoutes(
  app: FastifyInstance,
  workflow: (request: FastifyRequest) => PoolWorkflow,
  authorizePool: (request: FastifyRequest, poolId: string) => Promise<void>,
): void {
  app.get('/v1/admin/pool-proposals/options', async (request, reply) =>
    sendJson(reply, 200, await workflow(request).options()),
  );

  app.get('/v1/admin/pool-proposals', async (request, reply) =>
    sendJson(reply, 200, await workflow(request).proposals()),
  );

  app.post('/v1/admin/pool-proposals', async (request, reply) => {
    const input = createProposal(readJsonObject(request));
    return sendJson(reply, 202, await workflow(request).create(input, requireCaller(request).account));
  });

  app.get<{ Params: ProposalParams }>('/v1/admin/pool-proposals/:proposalId', async (request, reply) =>
    sendJson(reply, 200, await workflow(request).proposal(pathUuid(request.params.proposalId))),
  );

  app.post<{ Params: ProposalParams }>('/v1/admin/pool-proposals/:proposalId/withdraw', async (request, reply) => {
    const id = pathUuid(request.params.proposalId);
    return sendJson(reply, 202, await workflow(request).withdraw(id, requireCaller(request).account));
  });

  app.get('/v1/admin/pools', async (request, reply) => sendJson(reply, 200, await workflow(request).adminPools()));

  app.put<{ Params: PoolParams }>('/v1/admin/pools/:poolId/pause', async (request, reply) => {
    await authorizePool(request, request.params.poolId);
    return sendJson(
      reply,
      200,
      await workflow(request).setPaused(
        request.params.poolId,
        poolPaused(readJsonObject(request)),
        requireCaller(request).account,
      ),
    );
  });

  app.get<{ Params: PoolParams }>('/v1/pools/:poolId', async (request, reply) =>
    sendJson(reply, 200, await workflow(request).pool(request.params.poolId)),
  );
}
