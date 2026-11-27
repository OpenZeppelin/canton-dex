import { OnboardingApplication, PartyKey, PartySubmission, ReviewDecision } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireCaller } from '../iam/authentication.js';
import {
  listApplications,
  prepareParty,
  readOwnApplication,
  reviewApplication,
  submitApplication,
  submitParty,
  type OnboardingServices,
} from './workflow.js';

const onboardingId = Type.Object({ onboardingId: Type.String({ format: 'uuid' }) });
const trader = { access: 'TRADER' } as const;
const operator = { access: 'OPERATOR' } as const;

interface OnboardingPath {
  Params: { onboardingId: string };
}

/** Registers trader applications, party signing and operator reviews. */
export function registerOnboardingRoutes(app: FastifyInstance, services: OnboardingServices): void {
  /** Sends the literal JSON body `null` before the trader has applied. */
  app.get('/v1/onboardings/mine', { config: trader }, async (request, reply) =>
    reply.type('application/json').send(JSON.stringify(await readOwnApplication(services, requireCaller(request)))),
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
    { config: trader, schema: { params: onboardingId } },
    (request) => readOwnApplication(services, requireCaller(request), request.params.onboardingId),
  );

  /** Returns the onboarding record with the prepared topology and the multihash the wallet signs. */
  app.post<OnboardingPath & { Body: PartyKey }>(
    '/v1/onboardings/:onboardingId/party/prepare',
    { config: trader, schema: { params: onboardingId, body: PartyKey } },
    (request) => prepareParty(services, request.params.onboardingId, requireCaller(request), request.body.publicKey),
  );

  /** Accepts a new signature or retries a saved one. Returns the current registration and grant status. */
  app.post<OnboardingPath & { Body: PartySubmission }>(
    '/v1/onboardings/:onboardingId/party/submit',
    { config: trader, schema: { params: onboardingId, body: PartySubmission } },
    (request) => submitParty(services, request.params.onboardingId, requireCaller(request), request.body),
  );

  app.get('/v1/admin/onboardings', { config: operator }, (request) =>
    listApplications(services, requireCaller(request)),
  );

  app.post<OnboardingPath & { Body: ReviewDecision }>(
    '/v1/admin/onboardings/:onboardingId/review',
    { config: operator, schema: { params: onboardingId, body: ReviewDecision } },
    (request) => reviewApplication(services, request.params.onboardingId, requireCaller(request), request.body),
  );
}
