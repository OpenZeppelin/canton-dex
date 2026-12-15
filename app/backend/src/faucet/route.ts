import { FaucetClaimLookup, FaucetClaimPath, FaucetRequest, FaucetSubmission } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import { sendNullableJson } from '../platform/helpers.js';
import {
  listInstruments,
  prepareCip103Grant,
  prepareSnapClaim,
  listBalances,
  listClaims,
  findClaim,
  submitSnapClaim,
  type FaucetServices,
} from './workflow.js';

const trader = { access: 'TRADER' } as const;

/** Registers the test-token faucet and the trader's balances. Every route acts for the caller's verified party. */
export function registerFaucetRoutes(app: FastifyInstance, services: FaucetServices): void {
  app.get('/v1/faucet', { config: trader }, () => listInstruments(services));

  /** Grants the requested amounts and returns the hash the wallet signs to claim them. */
  app.post<{ Body: FaucetRequest }>(
    '/v1/faucet/claims',
    { config: trader, schema: { body: FaucetRequest } },
    (request) => prepareSnapClaim(services, requireCaller(request), request.body),
  );

  app.post<{ Body: FaucetRequest }>(
    '/v1/faucet/wallet-grants',
    { config: trader, schema: { body: FaucetRequest } },
    (request) => prepareCip103Grant(services, requireCaller(request), request.body),
  );

  /** Verifies the wallet's signature and mints the granted tokens into the trader's holdings. */
  app.post<{ Body: FaucetSubmission }>(
    '/v1/faucet/claims/submit',
    { config: trader, schema: { body: FaucetSubmission } },
    (request) => submitSnapClaim(services, requireCaller(request), request.body),
  );

  app.get<{ Params: FaucetClaimPath }>(
    '/v1/faucet/claims/:id',
    { config: trader, schema: { params: FaucetClaimPath } },
    async (request, reply) =>
      sendNullableJson(reply, await findClaim(services, requireCaller(request), request.params.id)),
  );

  app.post<{ Body: FaucetClaimLookup }>(
    '/v1/faucet/claims/status',
    { config: trader, schema: { body: FaucetClaimLookup } },
    (request) => listClaims(services, requireCaller(request), request.body.grantIds),
  );

  app.get('/v1/balances', { config: trader }, (request) => listBalances(services, requireCaller(request)));
}
