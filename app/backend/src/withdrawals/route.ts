import { WithdrawalRequestInput, WithdrawalRequestListQuery, WithdrawalRequestPath } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { listWithdrawalRequests, recordWithdrawalRequest, type WithdrawalRequestServices } from './workflow.js';

/** Registers the trader's withdrawal requests and the operator's list of them. */
export function registerWithdrawalRoutes(app: FastifyInstance, services: WithdrawalRequestServices): void {
  app.put<{ Params: WithdrawalRequestPath; Body: WithdrawalRequestInput }>(
    '/v1/withdrawal-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: WithdrawalRequestPath, body: WithdrawalRequestInput } },
    (request) => recordWithdrawalRequest(services, requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Querystring: WithdrawalRequestListQuery }>(
    '/v1/withdrawal-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: WithdrawalRequestListQuery } },
    (request) => listWithdrawalRequests(services, requireCaller(request), request.query),
  );
}
