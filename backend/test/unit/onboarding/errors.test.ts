import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Caller } from '../../../src/iam/authentication.js';
import { registerOnboardingRoutes } from '../../../src/onboarding/routes.js';
import { OnboardingStore } from '../../../src/onboarding/store.js';
import { OnboardingWorkflow } from '../../../src/onboarding/workflow.js';
import type { Database } from '../../../src/platform/database.js';
import { createServer } from '../../../src/platform/server.js';
import { PartiesDouble } from './progress.js';

const ONBOARDING_ID = randomUUID();
const CALLER: Caller = {
  account: { id: randomUUID(), issuer: 'issuer', subject: 'operator', displayName: 'Operator', role: 'OPERATOR' },
  accessToken: 'token',
};
const APPLICATION = {
  legalName: 'David',
  countryCode: 'AR',
  documents: [
    {
      id: randomUUID(),
      category: 'IDENTITY',
      fileName: 'identity.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 1234,
      simulated: true,
    },
  ],
};

describe('public onboarding errors', () => {
  let app: FastifyInstance;
  let database: Kysely<Database>;

  beforeEach(() => {
    // These invalid requests stop before writes; an owned-resource lookup returns no rows.
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    app = createServer();
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = CALLER;
      done();
    });
    const parties = new PartiesDouble();
    const store = new OnboardingStore(database, parties, 'package');
    vi.spyOn(store, 'pools').mockResolvedValue([
      { poolId: 'pool', name: 'Pool', paused: false, pausedAt: null, hasLiquidity: null, instrumentPair: null },
    ]);
    const workflow = new OnboardingWorkflow(
      store,
      () => Promise.reject(new Error('Invalid onboarding must not reach the ledger')),
      parties,
      app.log,
    );
    registerOnboardingRoutes(
      app,
      store,
      workflow,
      () => Promise.resolve(),
      () => Promise.resolve(['pool']),
    );
  });

  afterEach(async () => {
    await app.close();
    await database.destroy();
  });

  it.each(['', ' ', '\t'])(
    'identifies a blank legal name before other missing application fields',
    async (legalName) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/onboardings',
        payload: { legalName, countryCode: 'AR' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toBe('application/problem+json');
      expect(response.json()).toEqual({
        status: 400,
        title: 'Bad Request',
        code: 'INVALID_LEGAL_NAME',
        detail: 'Legal name is required',
      });
    },
  );

  it('identifies a legal name above the supported length', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/onboardings',
      payload: { ...APPLICATION, legalName: 'a'.repeat(121) },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'INVALID_LEGAL_NAME',
      detail: 'Legal name must be at most 120 characters',
    });
  });

  it.each([1.5, -1, 10_485_761, null, '1.5', '9223372036854775808'])(
    'identifies invalid document size %s through the JSON decoder',
    async (sizeBytes) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/onboardings',
        payload: { ...APPLICATION, documents: [{ ...APPLICATION.documents[0], sizeBytes }] },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        code: 'INVALID_DOCUMENT_SIZE',
        detail: 'Document sizeBytes must be an integer between 0 and 10485760',
      });
    },
  );

  it.each([
    {
      decision: 'APPROVED',
      approvedPoolIds: ['missing-pool'],
      partyHint: 'dex_david',
      code: 'UNKNOWN_ONBOARDING_POOL',
      detail: 'Unknown or incompatible pool',
    },
    {
      decision: 'APPROVED',
      approvedPoolIds: ['pool'],
      partyHint: 'invalid party hint',
      code: 'INVALID_PARTY_HINT',
      detail:
        'Party hint must start with dex_ and contain a name using lowercase letters, digits and underscores (64 characters maximum)',
    },
    {
      decision: 'APPROVED',
      approvedPoolIds: [],
      partyHint: 'dex_david',
      code: 'INVALID_ONBOARDING_REVIEW',
      detail: 'Approval requires pools and a valid partyHint',
    },
    {
      decision: 'REJECTED',
      approvedPoolIds: ['pool'],
      partyHint: null,
      code: 'INVALID_ONBOARDING_REVIEW',
      detail: 'Rejection cannot include pools or a partyHint',
    },
  ])('preserves the public $code review error', async ({ decision, approvedPoolIds, partyHint, code, detail }) => {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/admin/onboardings/${ONBOARDING_ID}/review`,
      payload: { decision, approvedPoolIds, partyHint },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code, detail });
  });

  it('identifies a malformed public key without returning crypto internals', async () => {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/onboardings/${ONBOARDING_ID}/party/prepare`,
      payload: { publicKey: 'not-base64' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      code: 'INVALID_PARTY_KEY',
      detail: 'Expected canonical Ed25519 or secp256k1 SPKI public key',
    });
  });

  it('keeps missing or unowned onboarding records private', async () => {
    const response = await app.inject({ method: 'GET', url: `/v1/onboardings/${ONBOARDING_ID}` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ status: 404, title: 'Not Found', detail: 'Resource not found' });
  });
});
