import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { invalidBody } from '../platform/errors.js';
import { sendJson } from '../platform/problems.js';
import { readJsonObject } from '../platform/request.js';
import type { GovernanceWorkflow } from './workflow.js';

function identifier(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw invalidBody();
  return value;
}

export function registerGovernanceRoutes(app: FastifyInstance, governance: GovernanceWorkflow): void {
  app.get('/v1/governance', async (request, reply) =>
    sendJson(reply, 200, await governance.status(requireCaller(request).account)),
  );

  app.post('/v1/governance/propose', async (request, reply) => {
    const { poolId, successor } = readJsonObject(request);
    await governance.propose(requireCaller(request).account, identifier(poolId), identifier(successor));
    return reply.code(204).send();
  });

  app.post('/v1/governance/decide', async (request, reply) => {
    const { poolId, action } = readJsonObject(request);
    if (action !== 'accept' && action !== 'reject' && action !== 'withdraw') throw invalidBody();
    await governance.decide(requireCaller(request).account, identifier(poolId), action);
    return reply.code(204).send();
  });

  app.post('/v1/governance/access', async (request, reply) => {
    const { poolId, trader } = readJsonObject(request);
    await governance.approveAccess(requireCaller(request).account, identifier(poolId), identifier(trader));
    return reply.code(204).send();
  });
}
