import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { sendJson } from '../platform/problems.js';
import { readJsonObject } from '../platform/request.js';
import { faucetRequest, faucetStatusPreparation, faucetSubmission } from './requests.js';
import type { TokenWorkflow } from './workflow.js';

/** Registers the balance route and, when enabled, the development faucet routes. */
export function registerTokenRoutes(
  app: FastifyInstance,
  workflow: (request: FastifyRequest) => TokenWorkflow,
  faucetEnabled: boolean,
): void {
  app.get('/v1/balances', async (request, reply) => {
    const caller = requireCaller(request);
    return sendJson(reply, 200, await workflow(request).balances(caller.account, caller.accessToken));
  });
  if (!faucetEnabled) return;

  app.get('/v1/dev/faucet', async (request, reply) =>
    sendJson(
      reply,
      200,
      await workflow(request).status(requireCaller(request).account, faucetStatusPreparation(request.query)),
    ),
  );

  app.post('/v1/dev/faucet/prepare', async (request, reply) => {
    const caller = requireCaller(request);
    const body = request.body;
    const amounts =
      body === undefined || (body instanceof Buffer && body.length === 0)
        ? undefined
        : faucetRequest(readJsonObject(request));
    return sendJson(reply, 200, await workflow(request).prepare(caller.account, caller.accessToken, amounts));
  });

  app.post('/v1/dev/faucet/submit', async (request, reply) => {
    const submission = faucetSubmission(readJsonObject(request));
    const caller = requireCaller(request);
    return sendJson(reply, 202, await workflow(request).submit(caller.account, caller.accessToken, submission));
  });
}
