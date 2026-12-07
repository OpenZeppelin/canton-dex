import { DepositRequestInput, DepositRequestListQuery, DepositRequestPath } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { listDepositRequests, recordDepositRequest, type DepositRequestServices } from './workflow.js';

export function registerDepositRequestRoutes(app: FastifyInstance, services: DepositRequestServices): void {
  app.put<{ Params: DepositRequestPath; Body: DepositRequestInput }>(
    '/v1/deposit-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: DepositRequestPath, body: DepositRequestInput } },
    (request) => recordDepositRequest(services, requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Querystring: DepositRequestListQuery }>(
    '/v1/deposit-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: DepositRequestListQuery } },
    (request) => listDepositRequests(services, requireCaller(request), request.query),
  );
}
