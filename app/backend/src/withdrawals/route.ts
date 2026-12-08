import {
  LiquidityRequestListQuery,
  LiquidityRequestPath,
  LiquidityRequestSubmission,
  WithdrawalQuote,
  WithdrawalQuoteInput,
  WithdrawalRequestInput,
} from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import * as withdrawals from './workflow.js';

/** Registers the trader's withdrawal requests and the operator's list of them. */
export function registerWithdrawalRoutes(app: FastifyInstance, services: withdrawals.WithdrawalRequestServices): void {
  async function loadSigningServices() {
    const { withdrawalLedger } = await import('./withdrawal-ledger.js');
    return { db: services.db, ledger: withdrawalLedger };
  }
  app.post<{ Body: WithdrawalQuoteInput }>(
    '/v1/withdrawal-requests/quote',
    { config: { access: 'TRADER' }, schema: { body: WithdrawalQuoteInput } },
    async (request) => withdrawals.quoteWithdrawal(await loadSigningServices(), requireCaller(request), request.body),
  );
  app.put<{ Params: LiquidityRequestPath; Body: WithdrawalQuote }>(
    '/v1/withdrawal-requests/:requestId/prepare',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: WithdrawalQuote } },
    async (request) =>
      withdrawals.prepareWithdrawal(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.post<{ Params: LiquidityRequestPath; Body: LiquidityRequestSubmission }>(
    '/v1/withdrawal-requests/:requestId/submit',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: LiquidityRequestSubmission } },
    async (request) =>
      withdrawals.submitWithdrawal(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body,
      ),
  );
  app.get<{ Params: LiquidityRequestPath }>(
    '/v1/withdrawal-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath } },
    async (request) =>
      withdrawals.reconcileWithdrawal(await loadSigningServices(), requireCaller(request), request.params.requestId),
  );
  // TEMPORARY(withdrawal ticket signing): the unsigned request, deleted once the ticket signs.
  app.put<{ Params: LiquidityRequestPath; Body: WithdrawalRequestInput }>(
    '/v1/withdrawal-requests/:requestId',
    { config: { access: 'TRADER' }, schema: { params: LiquidityRequestPath, body: WithdrawalRequestInput } },
    (request) =>
      withdrawals.recordWithdrawalRequest(services, requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Querystring: LiquidityRequestListQuery }>(
    '/v1/withdrawal-requests',
    { config: { access: 'OPERATOR' }, schema: { querystring: LiquidityRequestListQuery } },
    (request) => withdrawals.listWithdrawalRequests(services, requireCaller(request), request.query),
  );
}
