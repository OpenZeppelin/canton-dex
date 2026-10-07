import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { invalidBody } from '../platform/errors.js';
import { sendJson } from '../platform/problems.js';
import { pathUuid, readJsonObject } from '../platform/request.js';
import type { PoolAccessWorkflow } from './access.js';

export function registerPoolAccessRoutes(app: FastifyInstance, access: PoolAccessWorkflow): void {
  app.get('/v1/pool-access', async (request, reply) =>
    sendJson(reply, 200, await access.access(requireCaller(request).account)),
  );
  app.post<{ Params: { poolId: string } }>('/v1/pools/:poolId/access-requests', async (request, reply) =>
    sendJson(reply, 202, await access.request(requireCaller(request).account, request.params.poolId)),
  );
  app.get('/v1/admin/pool-access-requests', async (request, reply) =>
    sendJson(reply, 200, await access.requests(requireCaller(request).account)),
  );
  app.post<{ Params: { id: string } }>('/v1/admin/pool-access-requests/:id/decision', async (request, reply) => {
    const id = pathUuid(request.params.id);
    const { action } = readJsonObject(request);
    if (action !== 'approve' && action !== 'reject') throw invalidBody();
    const result = await access.decide(requireCaller(request).account, id, action);
    return sendJson(reply, result.status === 'APPROVING' ? 202 : 200, result);
  });
}
