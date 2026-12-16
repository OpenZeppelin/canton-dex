import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError } from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import { registerDepositRequestRoutes } from '../deposits/route.js';
import type { FaucetLedger } from '../faucet/faucet-ledger.js';
import { registerFaucetRoutes } from '../faucet/route.js';
import { registerAuthentication } from '../iam/authentication.js';
import { registerIamRoutes } from '../iam/route.js';
import { findOrCreateAccount } from '../iam/store.js';
import type { OnboardingLedger } from '../onboarding/onboarding-ledger.js';
import type { ExternalParties } from '../onboarding/external-parties.js';
import { registerOnboardingRoutes } from '../onboarding/route.js';
import { registerPositionRoutes } from '../positions/route.js';
import { registerSwapRoutes } from '../swaps/route.js';
import { registerWithdrawalRequestRoutes } from '../withdrawals/route.js';
import type { PoolQueries } from '../venue/workflow.js';
import { registerVenueRoutes } from '../venue/route.js';
import type { Db } from './database.js';
import { HttpError, REQUEST_FAILED_MESSAGE, sendProblem } from './errors.js';

interface ApplicationOptions extends PoolQueries {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly ledger: OnboardingLedger;
  readonly faucet: FaucetLedger;
  readonly issuer: string;
  readonly jwks: JWTVerifyGetKey;
}

/**
 * Creates the API with authentication, routes, rate limits and public error handling.
 * The caller starts listening. Closing the app also destroys the supplied database pool.
 */
export async function createApp({
  db,
  parties,
  ledger,
  faucet,
  loadOperatorPools,
  listTraderPools,
  issuer,
  jwks,
}: ApplicationOptions) {
  // Request bodies must match their schema exactly: no coercion and no dropped fields.
  const app = Fastify({ logger: true, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  app.addHook('onClose', () => db.destroy());
  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    if (error instanceof HttpError) return sendProblem(reply, error.status, error.message, error.code);
    if (error.validation) return sendProblem(reply, 400, error.message, 'INVALID_REQUEST');
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return sendProblem(reply, error.statusCode, error.message);
    }
    request.log.error({ err: error }, REQUEST_FAILED_MESSAGE);
    return sendProblem(reply, 500, REQUEST_FAILED_MESSAGE);
  });
  await app.register(rateLimit, { global: false });
  app.addHook('onRequest', app.rateLimit());
  registerAuthentication(app, {
    issuer,
    keys: jwks,
    findOrCreateAccount: (tokenIssuer, subject, displayName) =>
      findOrCreateAccount(db, tokenIssuer, subject, displayName),
  });
  // A response for a caller carries that account's data, which no cache may keep.
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.caller) reply.header('Cache-Control', 'no-store');
    return payload;
  });
  registerIamRoutes(app, db);
  registerVenueRoutes(app, { db, loadOperatorPools, listTraderPools });
  registerDepositRequestRoutes(app, { db, loadOperatorPools, listTraderPools });
  registerOnboardingRoutes(app, { db, parties, ledger, loadOperatorPools, log: app.log });
  registerFaucetRoutes(app, { db, ledger: faucet });
  registerPositionRoutes(app, { db, ledger: faucet, listTraderPools });
  registerSwapRoutes(app, { db, loadOperatorPools });
  registerWithdrawalRequestRoutes(app, { db, loadOperatorPools, listTraderPools });
  return app;
}
