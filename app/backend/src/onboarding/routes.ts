import { OnboardingApplication, PartyKey, PartySubmission, ReviewDecision, type PoolSummary } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { requireCaller, type Caller } from '../iam/authentication.js';
import { AccessDenied } from '../platform/errors.js';
import {
  listApplications,
  prepareParty,
  readOwnApplication,
  reviewApplication,
  submitApplication,
  submitParty,
  type OnboardingServices,
} from './onboarding.js';

const onboardingId = Type.Object({ onboardingId: Type.String({ format: 'uuid' }) });
const trader = { access: 'TRADER' } as const;
const operator = { access: 'OPERATOR' } as const;

interface OnboardingPath {
  Params: { onboardingId: string };
}

/** Registers trader applications, party signing and operator reviews. */
export function registerOnboardingRoutes(
  app: FastifyInstance,
  services: OnboardingServices,
  operatorPools: (operator: Caller) => Promise<PoolSummary[] | null>,
): void {
  /** A null result means the venue has not delegated its pools to this operator. */
  async function delegatedPools(caller: Caller): Promise<PoolSummary[]> {
    const pools = await operatorPools(caller);
    if (!pools) throw new AccessDenied();
    return pools;
  }

  /** Lists pools the operator may approve. Traders receive an empty list. */
  app.get('/v1/pools', { config: { access: 'authenticated' } }, async (request) => {
    const caller = requireCaller(request);
    return caller.account.role === 'OPERATOR' ? ((await operatorPools(caller)) ?? []) : [];
  });

  /** Answers JSON `null` before the trader has applied. */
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

  /** Prepares the topology for the trader's approved party and returns the hash to sign. */
  app.post<OnboardingPath & { Body: PartyKey }>(
    '/v1/onboardings/:onboardingId/party/prepare',
    { config: trader, schema: { params: onboardingId, body: PartyKey } },
    (request) => prepareParty(services, request.params.onboardingId, requireCaller(request), request.body.publicKey),
  );

  /** Verifies the wallet's signature, registers the party and issues the approved pool access. */
  app.post<OnboardingPath & { Body: PartySubmission }>(
    '/v1/onboardings/:onboardingId/party/submit',
    { config: trader, schema: { params: onboardingId, body: PartySubmission } },
    (request) => submitParty(services, request.params.onboardingId, requireCaller(request), request.body),
  );

  app.get('/v1/admin/onboardings', { config: operator }, async (request) => {
    await delegatedPools(requireCaller(request));
    return listApplications(services);
  });

  app.post<OnboardingPath & { Body: ReviewDecision }>(
    '/v1/admin/onboardings/:onboardingId/review',
    { config: operator, schema: { params: onboardingId, body: ReviewDecision } },
    async (request) => {
      const caller = requireCaller(request);
      return reviewApplication(
        services,
        request.params.onboardingId,
        caller.account,
        request.body,
        await delegatedPools(caller),
      );
    },
  );
}
