import type { FastifyInstance } from 'fastify';
import { requireCaller, type Caller } from '../iam/authentication.js';
import { sendJson } from '../platform/problems.js';
import { pathUuid } from '../platform/request.js';
import { checkKyc } from './kyc.js';
import { onboardingApplication, partyKey, partySubmission, reviewDecision } from './requests.js';
import type { OnboardingStore, ReviewPools } from './store.js';
import type { OnboardingWorkflow } from './workflow.js';

interface OnboardingParams {
  readonly onboardingId: string;
}

/** Registers trader applications, party signing and operator reviews after the authentication hook. */
export function registerOnboardingRoutes(
  app: FastifyInstance,
  store: OnboardingStore,
  operatorPools: (caller: Caller) => Promise<ReviewPools>,
  workflow: OnboardingWorkflow,
): void {
  /** Lists pools the operator may approve. Authenticated traders currently receive an empty list. */
  app.get('/v1/pools', async (request, reply) => {
    const caller = requireCaller(request);
    return sendJson(reply, 200, caller.account.role === 'OPERATOR' ? await operatorPools(caller) ?? [] : []);
  });

  /** Returns 200 with null when the trader has not submitted an application. */
  app.get('/v1/onboardings/mine', async (request, reply) =>
    sendJson(reply, 200, await workflow.mine(requireCaller(request))),
  );

  /**
   * Runs the current KYC check and saves the application. Returns it with status 201 and its URL
   * in Location. Duplicate submissions conflict; party creation is a separate step.
   */
  app.post('/v1/onboardings', async (request, reply) => {
    const application = onboardingApplication(request.body);
    const onboarding = await store.create(requireCaller(request).account, application, checkKyc(application));
    return sendJson(reply.header('location', `/v1/onboardings/${onboarding.id}`), 201, onboarding);
  });

  /** Returns the trader's application; another account's record is reported as 404. */
  app.get<{ Params: OnboardingParams }>('/v1/onboardings/:onboardingId', async (request, reply) => {
    const id = pathUuid(request.params.onboardingId);
    return sendJson(reply, 200, await workflow.getOwned(id, requireCaller(request)));
  });

  /** Prepares the topology for the trader's approved party and returns the hash to sign. */
  app.post<{ Params: OnboardingParams }>('/v1/onboardings/:onboardingId/party/prepare', async (request, reply) => {
    const id = pathUuid(request.params.onboardingId);
    return sendJson(reply, 200, await workflow.prepare(id, requireCaller(request), partyKey(request.body)));
  });

  /** Verifies the wallet's signature and submits the saved topology to the participant. */
  app.post<{ Params: OnboardingParams }>('/v1/onboardings/:onboardingId/party/submit', async (request, reply) => {
    const id = pathUuid(request.params.onboardingId);
    return sendJson(reply, 200, await workflow.submit(id, requireCaller(request), partySubmission(request.body)));
  });

  /** Returns all applications to currently delegated operators, including those with a saved decision. */
  app.get('/v1/admin/onboardings', async (request, reply) => {
    const caller = requireCaller(request);
    return sendJson(reply, 200, await store.list(caller.account, () => operatorPools(caller)));
  });

  /** Returns the saved review with status 200. Approval leaves party registration pending. */
  app.post<{ Params: OnboardingParams }>('/v1/admin/onboardings/:onboardingId/review', async (request, reply) => {
    const id = pathUuid(request.params.onboardingId);
    const caller = requireCaller(request);
    const decision = reviewDecision(request.body);
    return sendJson(reply, 200, await workflow.review(id, caller, decision, () => operatorPools(caller)));
  });
}
