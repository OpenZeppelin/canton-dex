import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { actAs, loadBootstrapIntent, recoverBootstrapRights, withBootstrapRights } from '../../src/bootstrap/venue.js';
import { Ledger } from '../../src/canton/ledger.js';
import { onboardingLedger } from '../../src/canton/onboarding-ledger.js';
import * as packageManifest from '../../src/canton/packages.js';
import * as catalogue from '../../src/canton/pools.js';
import { authenticate } from '../../src/iam/accounts.js';
import * as kyc from '../../src/onboarding/kyc.js';
import type { Onboarding } from '../../src/onboarding/model.js';
import type { ExternalParties, OnboardingIssuance } from '../../src/onboarding/workflow.js';
import { createDatabase, initializeDatabase, type Db } from '../../src/platform/database.js';
import { createApp } from '../../src/platform/server.js';

const connectionString = process.env.DEX_TEST_DATABASE_URL;
type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
const APPROVE = { decision: 'APPROVED', approvedPoolIds: ['operator-pool'], partyHint: null };
const REJECT = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };
const revokeRequest = (userId: string, party: string) => ({
  method: 'ledgerApi', params: {
    requestMethod: 'patch', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
    body: { identityProviderId: '', userId, rights: [actAs(party)] },
  },
});

describe.skipIf(!connectionString)('onboarding runtime with PostgreSQL', () => {
  const issuer = 'https://onboarding.test';
  const schema = `onboarding_${randomUUID().replaceAll('-', '')}`;
  const operatorPools = vi.fn(() => Promise.resolve([{ poolId: 'operator-pool', name: 'Operator pool' }]));
  const parties = {
    enableUser: vi.fn<ExternalParties['enableUser']>().mockResolvedValue(undefined),
    prepare: vi.fn<ExternalParties['prepare']>(),
    allocate: vi.fn<ExternalParties['allocate']>(),
    confirmed: vi.fn<ExternalParties['confirmed']>(),
  };
  const issuance = {
    ledgerEnd: vi.fn<OnboardingIssuance['ledgerEnd']>().mockResolvedValue(100),
    issue: vi.fn<OnboardingIssuance['issue']>(),
  };
  const unused = { id: 'unused', query: '#unused' };
  const templates = {
    dexId: 'dex', registryId: 'registry',
    delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
    pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
    config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
    access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
    attestation: { id: 'onboarding:KycAttestation:KycAttestation', query: '#onboarding:KycAttestation:KycAttestation' },
    factory: unused, proposal: unused, rules: unused, holding: unused, transfer: unused,
    allocation: unused, transferInterface: unused, allocationFactory: unused, allocationInterface: unused,
  };
  const cleanup: (() => Promise<void>)[] = [];
  let db: Db;
  let administrator: Db;
  let app: FastifyInstance;
  let privateKey: CryptoKey;
  let keys: ReturnType<typeof createLocalJWKSet>;

  async function bootstrapLedger(userId: string = randomUUID()) {
    const ledger = new Ledger('http://ledger.test', {
      configUrl: new URL('http://auth.test/discovery'), userId, clientId: 'bootstrap', clientSecret: 'local',
    });
    const request = vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
      if (params.resource === '/v2/authenticated-user') return Promise.resolve({ user: { id: userId } });
      if (params.resource === '/v2/state/connected-synchronizers') return Promise.resolve({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
      throw new Error(`Unexpected SDK initialization request: ${params.resource}`);
    });
    await ledger.sdk();
    request.mockReset();
    return ledger;
  }

  async function journaledParties(userId: string): Promise<readonly string[]> {
    const { rows } = await sql<{ party_id: string }>`
      SELECT party_id FROM bootstrap_grants WHERE user_id = ${userId} ORDER BY party_id`.execute(db);
    return rows.map((row) => row.party_id);
  }

  async function token(subject: string) {
    return new SignJWT({ name: `Display ${subject}`, roles: ['OPERATOR'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'onboarding-test' })
      .setIssuer(issuer).setSubject(subject).setAudience('backend')
      .setExpirationTime('5m').sign(privateKey);
  }

  async function request(subject: string, method: 'GET' | 'POST', url: string, payload?: object) {
    return app.inject({ method, url, headers: { authorization: `Bearer ${await token(subject)}` },
      ...(payload === undefined ? {} : { payload }) });
  }

  function review(subject: string, onboardingId: string, payload: object) {
    return request(subject, 'POST', `/v1/admin/onboardings/${onboardingId}/review`, payload);
  }

  const application = {
    legalName: 'Browser Trader', countryCode: 'AR', documentReferences: ['demo:identity'], documents: [],
  };

  async function apply(subject: string): Promise<Onboarding> {
    const response = await request(subject, 'POST', '/v1/onboardings', application);
    expect(response.statusCode).toBe(201);
    return response.json<Onboarding>();
  }

  /** Writes an onboarding row without request validation, then reads it through the API. */
  async function readStored(subject: string, stored: object, approvedPools?: string) {
    const account = await authenticate(db, issuer, subject, subject);
    const operator = await authenticate(db, issuer, 'operator', 'Operator');
    const id = randomUUID();
    await db.insertInto('onboardings').values({
      id, account_id: account.id, application: JSON.stringify(stored), kyc_result: 'PASS', party_mode: 'external',
      ...(approvedPools === undefined ? {} : {
        review_decision: 'APPROVED', reviewed_by: operator.id, reviewed_at: sql<string>`now()`,
        approved_pools: approvedPools,
      }),
    }).execute();
    return { id, response: await request(subject, 'GET', '/v1/onboardings/mine') };
  }

  async function startApp() {
    db = createDatabase({ connectionString, options: `-c search_path=${schema}` }, (error) => { throw error; });
    await initializeDatabase(db);
    app = await createApp({ db, issuer, keys, operatorPools, parties, issuance });
  }

  beforeAll(async () => {
    if (!connectionString) throw new Error('DEX_TEST_DATABASE_URL is required');
    const onError = (error: Error) => { throw error; };
    administrator = createDatabase({ connectionString }, onError);
    cleanup.push(() => administrator.destroy());
    await administrator.schema.createSchema(schema).execute();
    cleanup.push(() => administrator.schema.dropSchema(schema).cascade().execute());
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    keys = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: 'onboarding-test' }] });
    await startApp();
    await initializeDatabase(db);
    cleanup.push(() => app.close());
    const operator = await authenticate(db, issuer, 'operator', 'Operator');
    await db.updateTable('accounts').set({ role: 'OPERATOR', party_id: 'operator' }).where('id', '=', operator.id).execute();
  });

  afterAll(async () => {
    for (const close of cleanup.reverse()) {
      await close();
    }
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(['revocation', 'handover'] as const)('lists no eligible pools after delegation %s', async (change) => {
    const account = await authenticate(db, issuer, 'operator', 'Operator');
    await db.updateTable('accounts').set({ party_id: 'operator' }).where('id', '=', account.id).execute();
    const { delegation } = templates;
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(Ledger.prototype, 'primaryParty').mockResolvedValue('operator');
    const contracts = vi.spyOn(Ledger.prototype, 'contracts').mockResolvedValue(change === 'handover' ? [{
      contractId: 'successor-delegation', templateId: delegation.id, createdEventBlob: 'blob',
      value: { dvv: 'dvv', venueOperator: 'successor' },
    }] : []);
    expect(await catalogue.operatorPools(db, { account, accessToken: 'verified-test-token' })).toEqual([]);
    expect(contracts).toHaveBeenCalledExactlyOnceWith('operator', [delegation]);
  });

  it('retains the bootstrap intent until expiry, then renews only its deadline', async () => {
    const poolId = randomUUID();
    const deadline = new Date(Date.now() + 30_000).toISOString();
    await sql`INSERT INTO venue_bootstrap (pool_id, settlement_deadline, begin_offset)
      VALUES (${poolId}, ${deadline}, 123)`.execute(db);
    const intent = await loadBootstrapIntent(db, poolId, 999);
    expect(Date.parse(intent.deadline)).toBe(Date.parse(deadline));
    expect(intent.beginOffset).toBe(123);
    const before = Date.now();
    await sql`UPDATE venue_bootstrap SET settlement_deadline=${new Date(before - 30_000).toISOString()}
      WHERE pool_id=${poolId}`.execute(db);
    const renewed = await loadBootstrapIntent(db, poolId, 999);
    expect(Date.parse(renewed.deadline)).toBeGreaterThan(before);
    expect(renewed.beginOffset).toBe(123);
    const repeated = await loadBootstrapIntent(db, poolId, 1_234);
    expect(repeated).toEqual(renewed);
  });

  it('preserves existing rights and removes only its temporary grant after a bootstrap failure', async () => {
    const ledger = await bootstrapLedger();
    const userId = ledger.identity.userId;
    const call = vi.spyOn(ledger.provider, 'request').mockResolvedValue({ rights: [actAs('already-held')] });
    const failure = new Error('pool creation failed');
    await expect(withBootstrapRights(ledger, db, ['already-held', 'new-party'], () => Promise.reject(failure)))
      .rejects.toBe(failure);
    expect(call).toHaveBeenLastCalledWith(revokeRequest(userId, 'new-party'));
    expect(await journaledParties(userId)).toEqual([]);
  });

  it('journals before an ambiguous grant and attempts cleanup without running bootstrap', async () => {
    const ledger = await bootstrapLedger();
    const userId = ledger.identity.userId;
    const call = vi.spyOn(ledger.provider, 'request').mockImplementation(async ({ params }: ProviderRequest) => {
      if (params.requestMethod === 'get') return { rights: [] };
      if (params.requestMethod === 'post') {
        expect(await journaledParties(userId)).toEqual(['operator']);
        throw new Error('connection lost');
      }
      return {};
    });
    const run = vi.fn().mockResolvedValue(undefined);
    await expect(withBootstrapRights(ledger, db, ['operator'], run)).rejects.toThrow('connection lost');
    expect(run).not.toHaveBeenCalled();
    expect(call).toHaveBeenLastCalledWith(revokeRequest(userId, 'operator'));
    expect(await journaledParties(userId)).toEqual([]);
  });

  it('recovers an ambiguous revoke in a new process without touching another service user', async () => {
    const ledger = await bootstrapLedger();
    const userId = ledger.identity.userId;
    const otherUser = randomUUID();
    await sql`INSERT INTO bootstrap_grants (user_id, party_id) VALUES (${otherUser}, 'unrelated-party')`.execute(db);
    vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
      if (params.requestMethod === 'patch') return Promise.reject(new Error('revoke response lost'));
      return Promise.resolve({ rights: [] });
    });
    await expect(withBootstrapRights(ledger, db, ['operator'], () => Promise.resolve())).rejects.toThrow('revoke response lost');
    expect(await journaledParties(userId)).toEqual(['operator']);
    const restarted = await bootstrapLedger(userId);
    const call = vi.spyOn(restarted.provider, 'request').mockResolvedValue({});
    await recoverBootstrapRights(restarted, db);
    expect(call).toHaveBeenCalledExactlyOnceWith(revokeRequest(userId, 'operator'));
    expect(await journaledParties(userId)).toEqual([]);
    expect(await journaledParties(otherUser)).toEqual(['unrelated-party']);
  });

  it('preserves the bootstrap error and cleanup error while keeping the grant journal', async () => {
    const ledger = await bootstrapLedger();
    const userId = ledger.identity.userId;
    const failure = new Error('pool creation failed');
    const cleanupFailure = new Error('revoke response lost');
    vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) =>
      params.requestMethod === 'patch' ? Promise.reject(cleanupFailure) : Promise.resolve({ rights: [] }));
    const result = withBootstrapRights(ledger, db, ['operator'], () => Promise.reject(failure));
    await expect(result).rejects.toBeInstanceOf(AggregateError);
    await expect(result).rejects.toMatchObject({ errors: [failure, cleanupFailure] });
    expect(await journaledParties(userId)).toEqual(['operator']);
  });

  it('keys accounts by issuer and subject, including concurrent first requests', async () => {
    const [first, concurrent] = await Promise.all([
      authenticate(db, issuer, 'same-subject', 'Trader'),
      authenticate(db, issuer, 'same-subject', 'Trader'),
    ]);
    expect(first.id).toBe(concurrent.id);
    expect(first.role).toBe('TRADER');
    const otherIssuer = await authenticate(db, 'https://another.test', 'same-subject', 'Other');
    expect(otherIssuer.id).not.toBe(first.id);
  });

  it('persists the application and denies another trader access or review', async () => {
    const checkKyc = vi.spyOn(kyc, 'checkKyc');
    const onboarding = await apply('private-trader');
    expect(checkKyc).toHaveBeenCalledExactlyOnceWith(application);
    expect(onboarding.application).toEqual(application);
    expect(onboarding.kycResult).toBe('PASS');
    expect(onboarding.status).toBe('AWAITING_REVIEW_AND_PARTY');
    expect((await request('other-trader', 'GET', `/v1/onboardings/${onboarding.id}`)).statusCode).toBe(404);
    expect((await review('private-trader', onboarding.id, APPROVE)).statusCode).toBe(403);
    expect((await request('private-trader', 'GET', '/v1/me')).json()).toMatchObject({ role: 'TRADER', displayName: 'Display private-trader' });
    expect((await request('private-trader', 'GET', '/v1/swaps')).statusCode).toBe(403);
    expect((await request('operator', 'GET', '/v1/onboardings/mine')).statusCode).toBe(403);
    expect((await request('operator', 'POST', '/v1/onboardings', application)).statusCode).toBe(403);
    expect((await request('operator', 'GET', '/v1/admin/onboardings')).statusCode).toBe(200);
    expect((await request('private-trader', 'POST', '/v1/onboardings', application)).statusCode).toBe(409);
    expect((await request('private-trader', 'GET', '/v1/onboardings/mine')).json()).toEqual(onboarding);
  });

  it('validates simulated documents and persists their size boundaries', async () => {
    const documents = [0, 10_485_760].map((sizeBytes) => ({
      id: randomUUID(), category: 'IDENTITY', fileName: 'identity.pdf', mediaType: 'application/pdf', sizeBytes, simulated: true,
    }));
    for (const invalid of [{ documents: [] }, { documents: documents.map((document) => ({ ...document, simulated: false })) }]) {
      expect((await request('document-trader', 'POST', '/v1/onboardings', {
        legalName: application.legalName, countryCode: application.countryCode, ...invalid,
      })).statusCode).toBe(400);
    }
    const response = await request('document-trader', 'POST', '/v1/onboardings', {
      legalName: application.legalName, countryCode: application.countryCode, documents,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<Onboarding>().application).toEqual({
      legalName: application.legalName, countryCode: application.countryCode, documentReferences: [], documents,
    });
  });

  it('accepts applications without pools and only approves eligible nonempty selections', async () => {
    operatorPools.mockResolvedValueOnce([]);
    const onboarding = await apply('approval-trader');
    for (const invalid of [
      APPROVE,
      { ...APPROVE, approvedPoolIds: [] },
      { ...APPROVE, approvedPoolIds: ['unmanaged-pool'] },
      { ...APPROVE, partyHint: 'invalid' },
      { ...REJECT, approvedPoolIds: ['operator-pool'] },
    ]) {
      expect((await review('operator', onboarding.id, invalid)).statusCode).toBe(400);
    }
    const decision = { ...APPROVE, partyHint: 'dex_approved' };
    const approved = await review('operator', onboarding.id, decision);
    expect(approved.statusCode).toBe(200);
    expect(approved.json<Onboarding>().status).toBe('AWAITING_PARTY');
    expect((await review('operator', onboarding.id, decision)).json()).toEqual(approved.json());
  });

  it('binds only the signed party and confirms all selected pools after an interrupted issuance', async () => {
    const trader = 'signing-trader';
    const { id } = await apply(trader);
    const pools = ['first-pool', 'second-pool'];
    operatorPools.mockResolvedValueOnce(pools.map((poolId) => ({ poolId, name: poolId })));
    const decision = { ...APPROVE, approvedPoolIds: pools, partyHint: 'dex_signer' };
    expect((await review('operator', id, decision)).statusCode).toBe(200);

    const key = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const challenge = Buffer.concat([Buffer.from([0x12, 0x20]), randomBytes(32)]);
    const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const partyId = 'dex_signer::participant-namespace';
    parties.prepare.mockResolvedValue({
      publicKey, partyId, multiHash: challenge.toString('base64'), publicKeyFingerprint: 'signing-key',
      participantId: 'participant', synchronizerId: 'sync', topologyTransactions: ['dG9wb2xvZ3k='],
    });
    const route = `/v1/onboardings/${id}/party`;
    const prepare = () => request(trader, 'POST', `${route}/prepare`, { publicKey });
    const prepared = await prepare();
    expect(prepared.statusCode).toBe(200);
    let preparationId = prepared.json<Onboarding>().party?.preparationId;
    expect(preparationId).toBeTypeOf('string');
    const submit = (as: string, hash: Buffer) => request(as, 'POST', `${route}/submit`, {
      preparationId, signature: sign('sha256', hash, key.privateKey).toString('base64'),
    });
    await sql`UPDATE onboardings SET preparation_expires_at = now() WHERE id = ${id}`.execute(db);
    expect((await submit(trader, challenge)).statusCode).toBe(409);
    const renewed = (await prepare()).json<Onboarding>().party?.preparationId;
    expect(renewed).not.toBe(preparationId);
    expect((await submit(trader, challenge)).statusCode).toBe(409);
    preparationId = renewed;
    expect((await submit('other-trader', challenge)).statusCode).toBe(404);
    expect((await submit(trader, randomBytes(34))).statusCode).toBe(400);
    expect(parties.allocate).not.toHaveBeenCalled();
    expect(issuance.issue).not.toHaveBeenCalled();

    let allocated = false;
    parties.confirmed.mockImplementation(() => Promise.resolve(allocated));
    parties.allocate.mockImplementationOnce(() => {
      allocated = true;
      return Promise.resolve();
    });
    issuance.issue.mockImplementation((...args) => onboardingLedger.issue(...args));
    const ledger = catalogue.operatorLedger;
    const reader = await bootstrapLedger();
    vi.spyOn(ledger, 'sdk').mockResolvedValue(await reader.sdk());
    vi.spyOn(reader.provider, 'request').mockResolvedValue({ rights: [actAs('operator'), { kind: { CanReadAs: { value: { party: 'dvv' } } } }] });
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    vi.spyOn(ledger, 'ledgerEnd').mockResolvedValueOnce(100).mockResolvedValue(101);
    vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(pools.map((poolId) => ({
      name: poolId, poolId, dvv: 'dvv', delegationCid: 'delegation', configCid: poolId + '-config',
    })));
    const ledgerSubmit = vi.spyOn(ledger, 'submit').mockRejectedValue(new Error('Lost ledger response'));
    await submit(trader, challenge);
    const [commandId] = issuance.issue.mock.calls[0] ?? [];
    const createEvent = (templateId: string, contractId: string, signer: string, createArgument: object) =>
      ({ CreatedEvent: { templateId, contractId, signatories: [signer], observers: [partyId], createArgument } });
    const events = [
      createEvent(templates.attestation.id, 'attestation-cid', 'operator', { venueOperator: 'operator', trader: partyId, pools }),
      ...pools.map((poolId) => createEvent(templates.access.id, poolId + '-cid', 'dvv', { dvv: 'dvv', trader: partyId, poolCid: poolId })),
    ];
    vi.spyOn(ledger.provider, 'request').mockResolvedValue({ updates: [{
      update: { Transaction: { value: { events, commandId, updateId: 'issuance-update' } } },
    }] });
    const mine = () => request(trader, 'GET', '/v1/onboardings/mine');
    // An orphaned ledger response must resume the same command after a process restart.
    await app.close();
    await startApp();
    const completed = (await mine()).json<Onboarding>();
    expect(completed.status).toBe('COMPLETED');
    expect(completed.party).toMatchObject({ partyId, confirmed: true });
    expect(completed.ledgerSteps.map(({ status, updateId, contractId }) => [status, updateId, contractId])).toEqual([
      ['CONFIRMED', 'issuance-update', 'attestation-cid'],
      ...pools.map((poolId) => ['CONFIRMED', 'issuance-update', poolId + '-cid']),
    ]);
    expect((await request(trader, 'GET', '/v1/me')).json()).toMatchObject({ partyId });
    expect((await mine()).json()).toEqual(completed);
    expect(issuance.issue).toHaveBeenCalledTimes(2);
    const [first, retry] = issuance.issue.mock.calls;
    expect(first).toEqual([expect.any(String), 100, 'operator', partyId, pools]);
    expect(retry).toEqual(first);
    expect(ledgerSubmit).toHaveBeenCalledExactlyOnceWith(['operator'], ['dvv'], [
      { CreateCommand: { templateId: templates.attestation.id, createArguments: { venueOperator: 'operator', trader: partyId, pools } } },
      ...pools.map((poolId) => ({ ExerciseCommand: {
        templateId: templates.delegation.id, contractId: 'delegation', choice: 'VenueDelegation_GrantPoolAccess',
        choiceArgument: { configCid: poolId + '-config', trader: partyId },
      } })),
    ], { commandId, deduplicationOffset: 100 });
    expect(parties.allocate).toHaveBeenCalledTimes(1);
  });

  it('prevents a trader promoted to operator from reviewing their own application', async () => {
    const onboarding = await apply('promoted-trader');
    await db.updateTable('accounts').set({ role: 'OPERATOR' }).where('id', '=', onboarding.accountId).execute();
    expect((await review('promoted-trader', onboarding.id, APPROVE)).statusCode).toBe(403);
    const row = await db.selectFrom('onboardings').select('review_decision').where('id', '=', onboarding.id)
      .executeTakeFirstOrThrow();
    expect(row.review_decision).toBeNull();
  });

  it('reads historical applications with empty default lists and documents outside the request limits', async () => {
    const withoutLists = await readStored('historical-trader', { legalName: 'Historical', countryCode: 'AR' });
    expect(withoutLists.response.statusCode).toBe(200);
    expect(withoutLists.response.json<Onboarding>().application).toEqual({
      legalName: 'Historical', countryCode: 'AR', documentReferences: [], documents: [],
    });
    const document = {
      id: 'legacy-document-1', category: 'IDENTITY', fileName: 'old.pdf', mediaType: 'application/pdf',
      sizeBytes: 10_485_761, simulated: false,
    };
    const legacy = await readStored('legacy-trader', { legalName: 'Legacy', countryCode: 'AR', documents: [document] });
    expect(legacy.response.statusCode).toBe(200);
    expect(legacy.response.json<Onboarding>().application).toEqual({
      legalName: 'Legacy', countryCode: 'AR', documentReferences: [], documents: [document],
    });
  });

  it('reads stored approved pools with the text coercion of the stored decoder', async () => {
    const { response } = await readStored('coerced-pools-trader', application, '[123, true]');
    expect(response.statusCode).toBe(200);
    expect(response.json<Onboarding>().review?.approvedPoolIds).toEqual(['123', 'true']);
  });

  it.each(['[null]', '[{}]'])('reports stored approved pools %s as a server error', async (approvedPools) => {
    const { id, response } = await readStored(`invalid-pools-${approvedPools}`, application, approvedPools);
    expect(response.statusCode).toBe(500);
    await db.deleteFrom('onboardings').where('id', '=', id).execute();
  });

  it('serializes competing reviews and keeps rejection after the server restarts', async () => {
    const onboarding = await apply('rejected-trader');
    expect((await review('operator', onboarding.id, REJECT)).statusCode).toBe(200);
    expect((await review('operator', onboarding.id, APPROVE)).statusCode).toBe(409);
    const concurrent = await apply('concurrent-trader');
    const competing = await Promise.all([
      review('operator', concurrent.id, REJECT),
      review('operator', concurrent.id, APPROVE),
    ]);
    expect(competing.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    await app.close();
    await startApp();
    const resumed = (await request('rejected-trader', 'GET', '/v1/onboardings/mine')).json<Onboarding>();
    expect(resumed.status).toBe('REJECTED');
    expect(resumed.party).toBeNull();
    expect(resumed.ledgerSteps).toEqual([]);
    expect(resumed.review?.approvedPoolIds).toEqual([]);
  });
});
