import {
  DepositQuote,
  DepositQuoteInput,
  DepositRequestInput,
  LiquidityRequestListQuery,
  LiquidityRequestPath,
  LiquidityRequestSubmission,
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
  app.put<{ Params: LiquidityRequestPath; Body: DepositQuote }>(
    '/v1/deposit-requests/:requestId/prepare',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: DepositQuote } },
    async (request) =>
      deposits.prepareDeposit(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.post<{ Params: LiquidityRequestPath; Body: LiquidityRequestSubmission }>(
    '/v1/deposit-requests/:requestId/submit',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: LiquidityRequestSubmission } },
    async (request) =>
      deposits.submitDeposit(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.get<{ Params: LiquidityRequestPath }>(
    '/v1/deposit-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath } },
    async (request) =>
      deposits.reconcileDeposit(await loadSigningServices(), requireCaller(request), request.params.requestId),
  );
  app.put<{ Params: LiquidityRequestPath; Body: DepositRequestInput }>(
    '/v1/deposit-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: DepositRequestInput } },
    (request) =>
      deposits.recordDepositRequest(services, requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Querystring: LiquidityRequestListQuery }>(
    '/v1/deposit-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: LiquidityRequestListQuery } },
    (request) => deposits.listDepositRequests(services, requireCaller(request), request.query),
  );
}
