import {
  OnboardingApplication,
  OnboardingPath as OnboardingParams,
  PartyChallengeRequest,
  PartyConfirmation,
  PartyKey,
  PartySubmission,
  ReviewDecision,
} from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import {
  challengeParty,
  confirmPartyChallenge,
  discardPartyChallenge,
  ensureWalletUser,
  listOnboardings,
  prepareParty,
  readOwnOnboarding,
  retryIssuance,
  reviewOnboarding,
  submitApplication,
  submitParty,
  type OnboardingServices,
} from './workflow.js';

const trader = { access: 'TRADER' } as const;
const operator = { access: 'OPERATOR' } as const;

interface OnboardingPath {
  Params: OnboardingParams;
}

/** Registers trader applications, party signing and operator reviews. */
export function registerOnboardingRoutes(app: FastifyInstance, services: OnboardingServices): void {
  /** Sends the literal JSON body `null` before the trader has applied. */
  app.get('/v1/onboardings/mine', { config: trader }, async (request, reply) =>
    reply.type('application/json').send(JSON.stringify(await readOwnOnboarding(services, requireCaller(request)))),
  );

  app.post('/v1/onboardings/mine/wallet-user', { config: trader }, (request) =>
    ensureWalletUser(services, requireCaller(request)),
  );

  app.post<{ Body: OnboardingApplication }>(
    '/v1/onboardings',
    { config: trader, schema: { body: OnboardingApplication } },
    async (request, reply) => {
      const onboarding = await submitApplication(services, requireCaller(request).account, request.body);
      return reply.code(201).header('location', `/v1/onboardings/${onboarding.id}`).send(onboarding);
    },
  );

  app.get<OnboardingPath>(
    '/v1/onboardings/:onboardingId',
    { config: trader, schema: { params: OnboardingParams } },
    (request) => readOwnOnboarding(services, requireCaller(request), request.params.onboardingId),
  );

  /** Returns the onboarding record with the prepared topology and the multihash the wallet signs. */
  app.post<OnboardingPath & { Body: PartyKey }>(
    '/v1/onboardings/:onboardingId/party/prepare',
    { config: trader, schema: { params: OnboardingParams, body: PartyKey } },
    (request) => prepareParty(services, request.params.onboardingId, requireCaller(request), request.body.publicKey),
  );

  /** Accepts a new signature or retries a saved one. Returns the current registration and grant status. */
  app.post<OnboardingPath & { Body: PartySubmission }>(
    '/v1/onboardings/:onboardingId/party/submit',
    { config: trader, schema: { params: OnboardingParams, body: PartySubmission } },
    (request) => submitParty(services, request.params.onboardingId, requireCaller(request), request.body),
  );

  app.post<OnboardingPath & { Body: PartyChallengeRequest }>(
    '/v1/onboardings/:onboardingId/party/challenge',
    { config: trader, schema: { params: OnboardingParams, body: PartyChallengeRequest } },
    (request) => challengeParty(services, request.params.onboardingId, requireCaller(request), request.body),
  );

  app.post<OnboardingPath & { Body: PartyConfirmation }>(
    '/v1/onboardings/:onboardingId/party/confirm',
    { config: trader, schema: { params: OnboardingParams, body: PartyConfirmation } },
    (request) =>
      confirmPartyChallenge(services, request.params.onboardingId, requireCaller(request), request.body.preparationId),
  );

  app.post<OnboardingPath & { Body: PartyConfirmation }>(
    '/v1/onboardings/:onboardingId/party/discard',
    { config: trader, schema: { params: OnboardingParams, body: PartyConfirmation } },
    (request) =>
      discardPartyChallenge(services, request.params.onboardingId, requireCaller(request), request.body.preparationId),
  );

  app.post<OnboardingPath>(
    '/v1/onboardings/:onboardingId/issue',
    { config: trader, schema: { params: OnboardingParams } },
    (request) => retryIssuance(services, request.params.onboardingId, requireCaller(request)),
  );

  app.get('/v1/admin/onboardings', { config: operator }, (request) =>
    listOnboardings(services, requireCaller(request)),
  );

  app.post<OnboardingPath & { Body: ReviewDecision }>(
    '/v1/admin/onboardings/:onboardingId/review',
    { config: operator, schema: { params: OnboardingParams, body: ReviewDecision } },
    (request) => reviewOnboarding(services, request.params.onboardingId, requireCaller(request), request.body),
  );
}
