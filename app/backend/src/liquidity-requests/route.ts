import {
  LiquidityRequestListQuery,
  LiquidityRequestPath,
  LiquidityRequestSubmission,
  type LiquidityRequestKind,
} from '@canton-dex/shared';
import type { TSchema } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import type { VenueServices } from '../venue/workflow.js';
import type { RequestQuote, RequestWorkflow } from './workflow.js';

/** One kind's routes: its quote schemas, its ledger, loaded on first use, and its workflow. */
export interface LiquidityRequestRoutes<L, Q extends RequestQuote> {
  kind: LiquidityRequestKind;
  schemas: { quoteInput: TSchema; quote: TSchema };
  loadLedger: () => Promise<L>;
  workflow: RequestWorkflow<L, Q>;
}

/** Registers the trader's requests of the kind under `/v1/<kind>-requests` and the operator's list of them. */
export function registerLiquidityRequestRoutes<L, Q extends RequestQuote>(
  app: FastifyInstance,
  services: VenueServices,
  { kind, schemas, loadLedger, workflow }: LiquidityRequestRoutes<L, Q>,
): void {
  const path = `/v1/${kind}-requests`;
  const trader = { access: 'TRADER' } as const;
  const loadSigningServices = async () => ({ db: services.db, ledger: await loadLedger() });
  // The schemas validate the bodies, which Fastify cannot infer for a generic quote.
  app.post(`${path}/quote`, { config: trader, schema: { body: schemas.quoteInput } }, async (request) =>
    workflow.quote(await loadSigningServices(), requireCaller(request), request.body as Q['input']),
  );
  app.put<{ Params: LiquidityRequestPath }>(
    `${path}/:requestId/prepare`,
    { config: trader, schema: { params: LiquidityRequestPath, body: schemas.quote } },
    async (request) =>
      workflow.prepare(
        await loadSigningServices(),
        requireCaller(request),
        request.params.requestId,
        request.body as Q,
      ),
  );
  app.post<{ Params: LiquidityRequestPath; Body: LiquidityRequestSubmission }>(
    `${path}/:requestId/submit`,
    { config: trader, schema: { params: LiquidityRequestPath, body: LiquidityRequestSubmission } },
    async (request) =>
      workflow.submit(await loadSigningServices(), requireCaller(request), request.params.requestId, request.body),
  );
  app.get<{ Params: LiquidityRequestPath }>(
    `${path}/:requestId`,
    { config: trader, schema: { params: LiquidityRequestPath } },
    async (request) =>
      workflow.reconcile(await loadSigningServices(), requireCaller(request), request.params.requestId),
  );
  app.get<{ Querystring: LiquidityRequestListQuery }>(
    path,
    { config: { access: 'OPERATOR' }, schema: { querystring: LiquidityRequestListQuery } },
    (request) => workflow.list(services, requireCaller(request), request.query),
  );
}
