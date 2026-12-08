import {
  DepositQuote,
  DepositQuoteInput,
  DepositRequestInput,
  DepositRequestListQuery,
  DepositRequestPath,
  DepositSubmission,
} from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import * as deposits from './workflow.js';

export function registerDepositRequestRoutes(app: FastifyInstance, services: deposits.DepositRequestServices): void {
  async function loadSigningServices() {
    const { depositLedger } = await import('./deposit-ledger.js');
    return { db: services.db, ledger: depositLedger };
  }
  app.post<{ Body: DepositQuoteInput }>(
    '/v1/deposit-requests/quote',
    { config: { access: 'TRADER' }, schema: { body: DepositQuoteInput } },
    async (request) => deposits.quoteDeposit(await loadSigningServices(), requireCaller(request), request.body),
  );
  app.put<{ Params: DepositRequestPath; Body: DepositQuote }>(
    '/v1/deposit-requests/:requestId/prepare',
    { config: { access: 'TRADER' }, schema: { params: DepositRequestPath, body: DepositQuote } },
    async (request) =>
      deposits.prepareDeposit(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.post<{ Params: DepositRequestPath; Body: DepositSubmission }>(
    '/v1/deposit-requests/:requestId/submit',
    { config: { access: 'TRADER' }, schema: { params: DepositRequestPath, body: DepositSubmission } },
    async (request) =>
      deposits.submitDeposit(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.get<{ Params: DepositRequestPath }>(
    '/v1/deposit-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: DepositRequestPath } },
    async (request) =>
      deposits.reconcileDeposit(await loadSigningServices(), requireCaller(request), request.params.requestId),
  );
  app.put<{ Params: DepositRequestPath; Body: DepositRequestInput }>(
    '/v1/deposit-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: DepositRequestPath, body: DepositRequestInput } },
    (request) =>
      deposits.recordDepositRequest(services, requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Querystring: DepositRequestListQuery }>(
    '/v1/deposit-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: DepositRequestListQuery } },
    (request) => deposits.listDepositRequests(services, requireCaller(request), request.query),
  );
}
