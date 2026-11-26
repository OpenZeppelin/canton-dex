import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError } from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import type { PoolSummary, Profile } from '@canton-dex/shared';
import type { ExternalParties } from '../canton/external-parties.js';
import type { OnboardingLedger } from '../canton/onboarding-ledger.js';
import {
  accountParty,
  findOrCreateAccount,
  registerAuthentication,
  requireCaller,
  type Caller,
} from '../iam/authentication.js';
import { registerOnboardingRoutes } from '../onboarding/routes.js';
import type { Db } from './database.js';
import { HttpError, sendProblem } from './errors.js';

interface ApplicationOptions {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly ledger: OnboardingLedger;
  readonly operatorPools: (operator: Caller) => Promise<PoolSummary[] | null>;
  readonly issuer: string;
  readonly jwks: JWTVerifyGetKey;
}

/**
 * Creates the API with authentication, routes, rate limits and public error handling.
 * The caller starts listening. Closing the app also destroys the supplied database pool.
 */
export async function createApp({ db, parties, ledger, operatorPools, issuer, jwks }: ApplicationOptions) {
  // Request bodies must match their schema exactly: no coercion and no dropped fields.
  const app = Fastify({ logger: true, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  app.addHook('onClose', () => db.destroy());
  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    if (error instanceof HttpError) return sendProblem(reply, error.status, error.message, error.code);
    if (error.validation) return sendProblem(reply, 400, error.message, 'INVALID_REQUEST');
    if (error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500) {
      return sendProblem(reply, error.statusCode, error.message);
    }
    request.log.error({ err: error }, 'The request could not be completed');
    return sendProblem(reply, 500, 'The request could not be completed');
  });
  await app.register(rateLimit, { global: false });
  app.addHook('onRequest', app.rateLimit());
  registerAuthentication(app, {
    issuer,
    keys: jwks,
    findOrCreateAccount: (tokenIssuer, subject, displayName) =>
      findOrCreateAccount(db, tokenIssuer, subject, displayName),
  });
  app.get('/v1/me', { config: { access: 'authenticated' } }, async (request): Promise<Profile> => {
    const { account } = requireCaller(request);
    return {
      accountId: account.id,
      displayName: account.displayName,
      role: account.role,
      partyId: await accountParty(db, account.id),
    };
  });
  registerOnboardingRoutes(app, { db, parties, ledger, log: app.log }, operatorPools);
  return app;
}
