import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import type { JWTVerifyGetKey } from 'jose';
import type { OnboardingLedger } from '../canton/onboarding-ledger.js';
import { authenticate } from '../iam/accounts.js';
import { registerAuthentication, type Caller } from '../iam/authentication.js';
import { registerIamRoutes } from '../iam/routes.js';
import { registerLedgerRoutes } from '../ledger/routes.js';
import { registerOnboardingRoutes } from '../onboarding/routes.js';
import { OnboardingStore, type ReviewPools } from '../onboarding/store.js';
import { OnboardingWorkflow, type ExternalParties } from '../onboarding/workflow.js';
import type { Db } from './database.js';
import { HttpError } from './errors.js';
import { REQUEST_FAILED, sendProblem } from './problems.js';

interface ApplicationOptions {
  readonly db: Db;
  readonly parties: ExternalParties;
  readonly issuance: OnboardingLedger;
  readonly operatorPools: (caller: Caller) => Promise<ReviewPools>;
  readonly issuer: string;
  readonly keys: JWTVerifyGetKey;
}

/**
 * Creates the API with authentication, routes, rate limits and public error handling.
 * The caller starts listening. Closing the app also destroys the supplied database pool.
 */
export async function createApp({ db, parties, issuance, operatorPools, issuer, keys }: ApplicationOptions) {
  const app = Fastify({ logger: true });
  app.addHook('onClose', () => db.destroy());
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) return sendProblem(reply, error.status, error.message, error.code);
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
      error.statusCode >= 400 && error.statusCode < 500) {
      return sendProblem(reply, error.statusCode, error.message);
    }
    request.log.error({ err: error }, REQUEST_FAILED);
    return sendProblem(reply, 500, REQUEST_FAILED);
  });
  await app.register(rateLimit, { global: false });
  app.addHook('onRequest', app.rateLimit());
  registerAuthentication(app, {
    issuer,
    keys,
    authenticate: (issuer, subject, name) => authenticate(db, issuer, subject, name),
  });
  registerIamRoutes(app, db);
  const store = new OnboardingStore(db);
  const workflow = new OnboardingWorkflow(db, parties, issuance, store, app.log);
  registerOnboardingRoutes(app, store, operatorPools, workflow);
  registerLedgerRoutes(app);
  return app;
}
