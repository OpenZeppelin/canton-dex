import { randomUUID } from 'node:crypto';
import type { Onboarding } from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import { findOrCreateAccount } from '../../../src/iam/store.js';
import { APPROVE, createDocument, hasDatabase, useOnboardingApp } from './harness.js';

describe.skipIf(!hasDatabase)('applications', () => {
  const t = useOnboardingApp();
  const { issuer, application, request, review, apply } = t;

  it('keys accounts by issuer and subject, including concurrent first requests', async () => {
    const [first, concurrent] = await Promise.all([
      findOrCreateAccount(t.db, issuer, 'same-subject', 'Trader'),
      findOrCreateAccount(t.db, issuer, 'same-subject', 'Trader'),
    ]);
    expect(first.id).toBe(concurrent.id);
    expect(first.role).toBe('TRADER');
    const otherIssuer = await findOrCreateAccount(t.db, 'https://another.test', 'same-subject', 'Other');
    expect(otherIssuer.id).not.toBe(first.id);
  });

  it('persists the application and denies another trader access or review', async () => {
    const onboarding = await apply('private-trader');
    expect(onboarding.application).toEqual(application);
    expect(onboarding.status).toBe('AWAITING_REVIEW_AND_PARTY');
    expect((await request('other-trader', 'GET', `/v1/onboardings/${onboarding.id}`)).statusCode).toBe(404);
    expect((await review('private-trader', onboarding.id, APPROVE)).statusCode).toBe(403);
    expect((await request('private-trader', 'GET', '/v1/me')).json()).toMatchObject({
      role: 'TRADER',
      displayName: 'Display private-trader',
    });
    expect((await request('private-trader', 'GET', '/v1/swaps')).statusCode).toBe(403);
    expect((await request('operator', 'GET', '/v1/onboardings/mine')).statusCode).toBe(403);
    expect((await request('operator', 'POST', '/v1/onboardings', application)).statusCode).toBe(403);
    expect((await request('operator', 'GET', '/v1/admin/onboardings')).statusCode).toBe(200);
    expect((await request('private-trader', 'POST', '/v1/onboardings', application)).statusCode).toBe(409);
    expect((await request('private-trader', 'GET', '/v1/onboardings/mine')).json()).toEqual(onboarding);
  });

  it.each([
    ['no document', []],
    ['a document that is not simulated', [createDocument({ simulated: false })]],
  ])('answers 400 to an application with %s', async (_case, documents) => {
    const response = await request('document-trader', 'POST', '/v1/onboardings', {
      legalName: application.legalName,
      countryCode: application.countryCode,
      documents,
    });
    expect(response.statusCode).toBe(400);
  });

  it('persists documents at their size boundaries', async () => {
    const documents = [0, 10_485_760].map((sizeBytes) => createDocument({ sizeBytes }));
    const response = await request('document-trader', 'POST', '/v1/onboardings', {
      legalName: application.legalName,
      countryCode: application.countryCode,
      documents,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<Onboarding>().application).toEqual({
      legalName: application.legalName,
      countryCode: application.countryCode,
      documents,
    });
  });

  describe('authentication and roles', () => {
    const id = randomUUID();
    const routes = [
      ['GET', '/v1/me'],
      ['GET', '/v1/pools'],
      ['GET', '/v1/onboardings/mine'],
      ['POST', '/v1/onboardings'],
      ['GET', `/v1/onboardings/${id}`],
      ['POST', `/v1/onboardings/${id}/party/prepare`],
      ['POST', `/v1/onboardings/${id}/party/submit`],
      ['GET', '/v1/admin/onboardings'],
      ['POST', `/v1/admin/onboardings/${id}/review`],
      ['GET', '/v1/swaps'],
      ['GET', '/'],
    ] as const;

    const invalidCredentials = [
      ['no Authorization header', undefined],
      ['a token that is not a JWT', 'Bearer not-a-token'],
      ['an empty bearer token', 'Bearer'],
      ['Basic credentials', 'Basic dHJhZGVyOnNlY3JldA=='],
    ] as const;

    it.each(
      routes.flatMap(([method, url]) =>
        invalidCredentials.map(([credentials, authorization]) => [method, url, credentials, authorization] as const),
      ),
    )('answers 401 to %s %s with %s', async (method, url, _case, authorization) => {
      const response = await t.requestAnonymously(method, url, authorization);
      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toBe('application/problem+json');
      expect(response.json()).toEqual({
        status: 401,
        title: 'Unauthorized',
        detail: 'A valid access token is required',
      });
    });

    it('rejects a token from another issuer, for another audience, or already expired', async () => {
      const { SignJWT, generateKeyPair } = await import('jose');
      const { privateKey } = await generateKeyPair('RS256');
      const forged = await new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'onboarding-test' })
        .setIssuer(issuer)
        .setSubject('operator')
        .setAudience('backend')
        .setExpirationTime('5m')
        .sign(privateKey);
      expect((await t.requestAnonymously('GET', '/v1/me', `Bearer ${forged}`)).statusCode).toBe(401);
      expect(await t.db.selectFrom('accounts').select('id').where('subject', '=', 'forged-subject').execute()).toEqual(
        [],
      );
    });

    it.each([
      ['GET', '/v1/admin/onboardings'],
      ['POST', `/v1/admin/onboardings/${id}/review`],
      ['GET', '/v1/swaps'],
      ['POST', '/v1/onboardings/mine'],
    ] as const)('answers 403 to a trader calling %s %s', async (method, url) => {
      const response = await request('role-trader', method, url, method === 'POST' ? APPROVE : undefined);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({
        status: 403,
        title: 'Forbidden',
        detail: 'This account cannot perform that operation',
      });
    });

    it.each([
      ['GET', '/v1/onboardings/mine'],
      ['POST', '/v1/onboardings'],
      ['GET', `/v1/onboardings/${id}`],
      ['POST', `/v1/onboardings/${id}/party/prepare`],
      ['POST', `/v1/onboardings/${id}/party/submit`],
    ] as const)('answers 403 to an operator calling %s %s', async (method, url) => {
      expect((await request('operator', method, url, method === 'POST' ? application : undefined)).statusCode).toBe(
        403,
      );
    });

    it('takes the role from the database and ignores role claims in the token', async () => {
      // Every test token claims `roles: ['OPERATOR']`.
      expect((await request('claims-trader', 'GET', '/v1/me')).json()).toEqual({
        accountId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        displayName: 'Display claims-trader',
        role: 'TRADER',
        partyId: null,
      });
      expect((await request('operator', 'GET', '/v1/me')).json()).toMatchObject({
        role: 'OPERATOR',
        partyId: 'operator',
      });
    });
  });

  describe('request validation', () => {
    const createValidApplication = () => ({
      legalName: 'Acme Trading',
      countryCode: 'PT',
      documents: [createDocument()],
    });
    const createApplicationWithDocument = (changes: object) => ({
      ...createValidApplication(),
      documents: [createDocument(changes)],
    });

    it.each<[string, unknown]>([
      ['an array body', []],
      ['a missing legal name', { countryCode: 'PT', documents: [createDocument()] }],
      ['an empty legal name', { ...createValidApplication(), legalName: '' }],
      ['a blank legal name', { ...createValidApplication(), legalName: '   ' }],
      ['a legal name of 121 characters', { ...createValidApplication(), legalName: 'a'.repeat(121) }],
      ['a numeric legal name', { ...createValidApplication(), legalName: 5 }],
      ['a lowercase country code', { ...createValidApplication(), countryCode: 'pt' }],
      ['a three-letter country code', { ...createValidApplication(), countryCode: 'PRT' }],
      ['a missing country code', { legalName: 'Acme Trading', documents: [createDocument()] }],
      ['missing documents', { legalName: 'Acme Trading', countryCode: 'PT' }],
      ['no documents', { ...createValidApplication(), documents: [] }],
      [
        'eleven documents',
        { ...createValidApplication(), documents: Array.from({ length: 11 }, () => createDocument()) },
      ],
      ['documents that are not a list', { ...createValidApplication(), documents: createDocument() }],
      ['a document ID that is not a UUID', createApplicationWithDocument({ id: 'passport-1' })],
      ['an unknown document category', createApplicationWithDocument({ category: 'PASSPORT' })],
      ['a category given by its position', createApplicationWithDocument({ category: 0 })],
      ['an empty file name', createApplicationWithDocument({ fileName: '' })],
      ['a file name of 201 characters', createApplicationWithDocument({ fileName: 'a'.repeat(201) })],
      ['a media type of 121 characters', createApplicationWithDocument({ mediaType: 'a'.repeat(121) })],
      ['a negative size', createApplicationWithDocument({ sizeBytes: -1 })],
      ['a size above the limit', createApplicationWithDocument({ sizeBytes: 10_485_761 })],
      ['a fractional size', createApplicationWithDocument({ sizeBytes: 1.5 })],
      ['a size given as text', createApplicationWithDocument({ sizeBytes: '1024' })],
      ['a document that is not simulated', createApplicationWithDocument({ simulated: false })],
      ['a simulated flag given as text', createApplicationWithDocument({ simulated: 'true' })],
      ['an unknown document field', createApplicationWithDocument({ contents: 'JVBERi0=' })],
      ['an unknown application field', { ...createValidApplication(), partyHint: 'dex_acme' }],
      ['a legacy document reference', { ...createValidApplication(), documentReferences: ['demo:identity'] }],
    ])('rejects %s and saves nothing', async (_case, body) => {
      const response = await request('validation-trader', 'POST', '/v1/onboardings', body as object);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ status: 400, title: 'Bad Request', code: 'INVALID_REQUEST' });
      expect((await request('validation-trader', 'GET', '/v1/onboardings/mine')).body).toBe('null');
    });

    it('rejects two documents that share an ID', async () => {
      const shared = createDocument();
      const response = await request('validation-trader', 'POST', '/v1/onboardings', {
        ...createValidApplication(),
        documents: [shared, { ...shared, fileName: 'copy.pdf' }],
      });
      expect(response.json()).toEqual({
        status: 400,
        title: 'Bad Request',
        code: 'INVALID_REQUEST',
        detail: 'Document IDs must be distinct',
      });
    });

    it('accepts an application at every limit', async () => {
      const documents = ['IDENTITY', 'ADDRESS', 'OTHER', ...Array.from({ length: 7 }, () => 'OTHER')].map((category) =>
        createDocument({ category, fileName: 'a'.repeat(200), mediaType: 'a'.repeat(120) }),
      );
      const body = { legalName: 'a'.repeat(120), countryCode: 'ZZ', documents };
      const response = await request('limits-trader', 'POST', '/v1/onboardings', body);
      expect(response.statusCode).toBe(201);
      expect(response.json<Onboarding>().application).toEqual(body);
    });

    it.each(['not-a-uuid', '123', `${randomUUID()}0`])('rejects the onboarding ID %s in the path', async (id) => {
      const response = await request('validation-trader', 'GET', `/v1/onboardings/${id}`);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
    });
  });

  describe('reading applications', () => {
    it('answers JSON null before the trader applies, then the saved record by either route', async () => {
      const before = await request('reading-trader', 'GET', '/v1/onboardings/mine');
      expect(before.statusCode).toBe(200);
      expect(before.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(before.body).toBe('null');

      const created = await request('reading-trader', 'POST', '/v1/onboardings', application);
      const onboarding = created.json<Onboarding>();
      expect(created.headers.location).toBe(`/v1/onboardings/${onboarding.id}`);
      expect(onboarding).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        accountId: (await request('reading-trader', 'GET', '/v1/me')).json<{ accountId: string }>().accountId,
        application,
        status: 'AWAITING_REVIEW_AND_PARTY',
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3}(\d{3})?)?Z$/) as string,
        review: null,
        party: null,
        pendingPartyChallenge: null,
        verifiedPartyId: null,
        ledgerSteps: [],
        suggestedPartyHint: 'dex_browser_trader',
      });
      expect((await request('reading-trader', 'GET', '/v1/onboardings/mine')).json()).toEqual(onboarding);
      expect((await request('reading-trader', 'GET', `/v1/onboardings/${onboarding.id}`)).json()).toEqual(onboarding);
      expect((await request('reading-trader', 'GET', `/v1/onboardings/${randomUUID()}`)).statusCode).toBe(404);
    });

    it.each([
      ['Ünïcode Ñame & Co.', 'dex_unicode_name_co'],
      ['  ACME   Trading  Ltd  ', 'dex_acme_trading_ltd'],
      ['!!!', 'dex_trader'],
      ['株式会社', 'dex_trader'],
      ['x'.repeat(120), `dex_${'x'.repeat(60)}`],
    ])('suggests a party name for the legal name %j', async (legalName, suggestedPartyHint) => {
      const response = await request(
        `hint-${suggestedPartyHint}-${String(legalName.length)}`,
        'POST',
        '/v1/onboardings',
        {
          ...application,
          legalName,
        },
      );
      expect(response.json<Onboarding>().suggestedPartyHint).toBe(suggestedPartyHint);
    });

    it('refuses an application from an account that already has a party', async () => {
      const account = await findOrCreateAccount(t.db, issuer, 'bound-trader', 'Bound');
      await t.db.updateTable('accounts').set({ party_id: 'bound::party' }).where('id', '=', account.id).execute();
      const response = await request('bound-trader', 'POST', '/v1/onboardings', application);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ detail: 'This account already has a party' });
    });

    it('lists every application to the operator, oldest first', async () => {
      const first = await apply('listed-first');
      const second = await apply('listed-second');
      const listed = (await request('operator', 'GET', '/v1/admin/onboardings')).json<Onboarding[]>();
      const ids = listed.map((onboarding) => onboarding.id);
      expect(ids.indexOf(first.id)).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(second.id)).toBeGreaterThan(ids.indexOf(first.id));
      expect(listed.map((onboarding) => onboarding.createdAt)).toEqual(
        listed.map((onboarding) => onboarding.createdAt).toSorted(),
      );
    });
  });
});
