import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CryptoKeyFormat, SigningKeySpec, SigningKeyUsage, UntypedVersionedMessage, v30_topology } from '@canton-network/core-ledger-proto';
import { SDK } from '@canton-network/wallet-sdk';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { actAs, loadBootstrapIntent, recoverBootstrapRights, withBootstrapRights } from '../../src/bootstrap/venue.js';
import { Ledger } from '../../src/canton/ledger.js';
import { onboardingLedger, type OnboardingLedger } from '../../src/canton/onboarding-ledger.js';
import * as packageManifest from '../../src/canton/packages.js';
import { verifyEffectiveParty, verifyPreparedTopology } from '../../src/canton/party-topology.js';
import * as catalogue from '../../src/canton/pools.js';
import { authenticate } from '../../src/iam/accounts.js';
import * as kyc from '../../src/onboarding/kyc.js';
import type { Onboarding } from '../../src/onboarding/model.js';
import type { ReviewPools } from '../../src/onboarding/store.js';
import type { ExternalParties } from '../../src/onboarding/workflow.js';
import { createDatabase, initializeDatabase, type Db } from '../../src/platform/database.js';
import { HttpError } from '../../src/platform/errors.js';
import { createApp } from '../../src/platform/server.js';

const connectionString = process.env.DEX_TEST_DATABASE_URL;
type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
const APPROVE = { decision: 'APPROVED', approvedPoolIds: ['operator-pool'], partyHint: null };
const REJECT = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };
const readAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });
const revokeRequest = (userId: string, party: string) => ({
  method: 'ledgerApi', params: {
    requestMethod: 'patch', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
    body: { identityProviderId: '', userId, rights: [actAs(party)] },
  },
});

it('verifies the prepared and effective mappings against the wallet and venue', async () => {
  const { Enums_ParticipantPermission, PartyToParticipant } = v30_topology;
  const spki = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' });
  const prepared = { partyId: 'trader', participantId: 'venue', publicKey: spki.toString('base64') };
  const host = { participantUid: 'venue', permission: Enums_ParticipantPermission.CONFIRMATION };
  const key = { format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO, publicKey: spki, keySpec: SigningKeySpec.EC_CURVE25519,
    usage: [SigningKeyUsage.NAMESPACE, SigningKeyUsage.PROOF_OF_OWNERSHIP, SigningKeyUsage.PROTOCOL] };
  const original = PartyToParticipant.create({ party: 'trader', participants: [host], threshold: 1, partySigningKeys: { threshold: 1, keys: [key] } });
  verifyEffectiveParty(original, prepared);
  const tx = v30_topology.TopologyTransaction.create({ operation: v30_topology.Enums_TopologyChangeOp.ADD_REPLACE, serial: 1,
    mapping: { mapping: { oneofKind: 'partyToParticipant', partyToParticipant: original } } });
  const bytes = UntypedVersionedMessage.toBinary({ version: 30, wrapper: { oneofKind: 'data', data: v30_topology.TopologyTransaction.toBinary(tx) } });
  const topology = { ...prepared, topologyTransactions: [Buffer.from(bytes).toString('base64')],
    multiHash: await SDK.createOffline().utils.hash.topologyTransaction([bytes]) };
  await verifyPreparedTopology(topology, 'ED25519');
  await expect(verifyPreparedTopology({ ...topology, multiHash: '' }, 'ED25519')).rejects.toThrow('Invalid generated');
  await expect(verifyPreparedTopology({ ...topology, partyId: 'different-party' }, 'ED25519')).rejects.toMatchObject({ code: 'PARTY_TOPOLOGY_CHANGED' });
  for (const change of [
    { partySigningKeys: { threshold: 1, keys: [{ ...key, publicKey: randomBytes(spki.length) }] } },
    { partySigningKeys: { threshold: 2, keys: [key, { ...key, publicKey: randomBytes(spki.length) }] } },
    { partySigningKeys: { threshold: 1, keys: [{ ...key, usage: [SigningKeyUsage.NAMESPACE] }] } },
    { participants: [{ ...host, permission: Enums_ParticipantPermission.OBSERVATION }] },
  ]) {
    expect(() => { verifyEffectiveParty(PartyToParticipant.create({ ...original, ...change }), prepared); })
      .toThrow(expect.objectContaining({ code: 'PARTY_TOPOLOGY_CHANGED' }));
  }
});

describe.skipIf(!connectionString && process.env.CI !== 'true')('onboarding runtime with PostgreSQL', () => {
  const issuer = 'https://onboarding.test';
  const schema = `onboarding_${randomUUID().replaceAll('-', '')}`;
  const operatorPools = vi.fn<() => Promise<ReviewPools>>().mockResolvedValue([{ poolId: 'operator-pool', name: 'Operator pool' }]);
  const parties = {
    enableUser: vi.fn<ExternalParties['enableUser']>().mockResolvedValue(undefined),
    prepare: vi.fn<ExternalParties['prepare']>(),
    allocate: vi.fn<ExternalParties['allocate']>(),
    confirmed: vi.fn<ExternalParties['confirmed']>(),
  };
  const issuance = {
    ledgerEnd: vi.fn<OnboardingLedger['ledgerEnd']>().mockResolvedValue(100),
    issue: vi.fn<OnboardingLedger['issue']>(),
    recover: vi.fn<OnboardingLedger['recover']>(),
  };
  const unused = { id: 'unused', query: '#unused' };
  const templates = {
    dexId: 'dex', registryId: 'registry',
    delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
    pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
    config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
    access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
    attestation: { id: 'dex:KycAttestation:KycAttestation', query: '#canton-dex-ri:KycAttestation:KycAttestation' },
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

  async function approvedSigner(trader: string, pools = APPROVE.approvedPoolIds) {
    const { id } = await apply(trader);
    const partyHint = 'dex_' + trader.replaceAll('-', '_');
    operatorPools.mockResolvedValueOnce(pools.map((poolId) => ({ poolId, name: poolId })));
    expect((await review('operator', id, { ...APPROVE, approvedPoolIds: pools, partyHint })).statusCode).toBe(200);
    const key = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const challenge = Buffer.concat([Buffer.from([0x12, 0x20]), randomBytes(32)]);
    const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const partyId = partyHint + '::participant-namespace';
    parties.prepare.mockResolvedValue({
      publicKey, partyId, multiHash: challenge.toString('base64'), publicKeyFingerprint: 'signing-key',
      participantId: 'participant', synchronizerId: 'sync', topologyTransactions: ['dG9wb2xvZ3k='],
    });
    const route = `/v1/onboardings/${id}/party`;
    return {
      id, partyId,
      mine: () => request(trader, 'GET', '/v1/onboardings/mine'),
      prepare: () => request(trader, 'POST', `${route}/prepare`, { publicKey }),
      submit: (preparationId: string | undefined, as = trader, hash = challenge) => request(as, 'POST', `${route}/submit`, {
        preparationId, signature: sign('sha256', hash, key.privateKey).toString('base64'),
      }),
      retry: (preparationId: string | undefined) => request(trader, 'POST', `${route}/submit`, { preparationId }),
    };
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
    if (!connectionString && !process.env.PGPORT) throw new Error('PostgreSQL service port is missing in CI');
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

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it.each([
    ['active', [{ poolId: 'pool', name: 'BASE/QUOTE' }]], ['active without pools', []], ['revoked', null], ['handed over', null],
  ] as const)('scopes eligible pools to the venue while delegation is %s', async (state, expected) => {
    const account = await authenticate(db, issuer, 'operator', 'Operator');
    const ledger = catalogue.operatorLedger;
    const reader = await bootstrapLedger();
    vi.spyOn(ledger, 'sdk').mockResolvedValue(await reader.sdk());
    const rights = vi.spyOn(reader.provider, 'request').mockResolvedValue({ rights: [actAs('operator'), readAs('operator'), readAs('dvv')] });
    const { delegation, pool, config } = templates;
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    const contract = (contractId: string, templateId: string, value: Record<string, unknown>) =>
      ({ contractId, templateId, value, createdEventBlob: 'blob' });
    const venue = { dvv: 'dvv', venueOperator: 'operator' };
    const contracts = vi.spyOn(ledger, 'contracts').mockResolvedValue([
      contract('other-delegation', delegation.id, { ...venue, dvv: 'other-dvv' }),
      ...(state === 'revoked' ? [] : [contract('delegation', delegation.id, {
        ...venue, venueOperator: state === 'handed over' ? 'successor' : 'operator',
      })]),
      contract('pool', pool.id, { dvv: 'dvv', baseToken: { instrument: { id: 'BASE' } }, quoteToken: { instrument: { id: 'QUOTE' } } }),
      ...(state === 'active without pools' ? [] : [contract('config', config.id, { ...venue, poolCid: 'pool' })]),
    ]);
    const list = () => catalogue.operatorPools(db, { account, accessToken: 'verified-test-token' });
    expect(await list()).toEqual(expected);
    expect(contracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config]);
    if (state === 'active') {
      for (const readers of [['operator'], ['dvv', 'other-dvv']]) {
        rights.mockResolvedValueOnce({ rights: [actAs('operator'), ...readers.map(readAs)] });
        await expect(list()).rejects.toMatchObject({ status: 503 });
      }
      expect(contracts).toHaveBeenCalledTimes(1);
    }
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
    await expect(db.updateTable('onboardings').set({ approved_pools: JSON.stringify(APPROVE.approvedPoolIds) })
      .where('id', '=', onboarding.id).execute()).rejects.toMatchObject({ code: '23514' });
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

  it('recovers the signed party, KYC receipt and all grants from one operator command', async () => {
    const trader = 'signing-trader';
    const pools = ['first-pool', 'second-pool'];
    const { id, partyId, mine, prepare, submit, retry } = await approvedSigner(trader, pools);
    const prepared = await prepare();
    expect(prepared.statusCode).toBe(200);
    for (const topology of [{}, { partyId: null }, { partyId: 42 }, { partyId: ' ' }]) {
      await expect(db.updateTable('onboardings').set({ topology: JSON.stringify(topology), party_signature: 'signed' })
        .where('id', '=', id).execute()).rejects.toMatchObject({ code: '23514' });
    }
    let preparationId = prepared.json<Onboarding>().party?.preparationId;
    expect(preparationId).toBeTypeOf('string');
    await sql`UPDATE onboardings SET preparation_expires_at = now() WHERE id = ${id}`.execute(db);
    expect((await submit(preparationId)).statusCode).toBe(409);
    const renewed = (await prepare()).json<Onboarding>().party?.preparationId;
    expect(renewed).not.toBe(preparationId);
    expect((await submit(preparationId)).statusCode).toBe(409);
    preparationId = renewed;
    expect((await submit(preparationId, 'other-trader')).statusCode).toBe(404);
    expect((await submit(preparationId, trader, randomBytes(34))).statusCode).toBe(400);
    expect(parties.allocate).not.toHaveBeenCalled();
    expect(issuance.issue).not.toHaveBeenCalled();

    let allocated = false;
    parties.confirmed.mockImplementation(() => Promise.resolve(allocated));
    parties.allocate.mockImplementationOnce(() => {
      allocated = true;
      return Promise.resolve();
    });
    issuance.issue.mockImplementation((...args) => onboardingLedger.issue(...args));
    issuance.recover.mockImplementation((...args) => onboardingLedger.recover(...args));
    const ledger = catalogue.operatorLedger;
    const reader = await bootstrapLedger();
    vi.spyOn(ledger, 'sdk').mockResolvedValue(await reader.sdk());
    vi.spyOn(reader.provider, 'request').mockResolvedValue({ rights: [actAs('operator'), readAs('dvv')] });
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    vi.spyOn(ledger, 'ledgerEnd').mockResolvedValueOnce(104).mockResolvedValue(105);
    vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(pools.map((poolId) => ({
      name: poolId, poolId, dvv: 'dvv', delegationCid: 'delegation', configCid: poolId + '-config',
    })));
    const history: Record<string, unknown>[] = [{ lowestPageOffsetExclusive: 100, highestPageOffsetInclusive: 104, updates: [] }];
    let prunedOffset = 100;
    vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
      if (params.resource === '/v2/state/latest-pruned-offsets') return Promise.resolve({ participantPrunedUpToInclusive: prunedOffset });
      expect(params.resource).toBe('/v2/updates/get-updates-page');
      return Promise.resolve(history.shift());
    });
    const grantEvents = pools.flatMap((poolId) => [
      { ExercisedEvent: {
        templateId: templates.delegation.id, contractId: 'delegation', choice: 'VenueDelegation_GrantPoolAccess',
        choiceArgument: { trader: partyId, configCid: poolId + '-config' }, actingParties: ['operator'], exerciseResult: poolId + '-cid',
      } },
      { CreatedEvent: {
        templateId: templates.access.id, contractId: poolId + '-cid', signatories: ['dvv'], observers: [partyId],
        createArgument: { dvv: 'dvv', trader: partyId, poolCid: poolId },
      } },
    ]);
    const receiptArguments = { venueOperator: 'operator', trader: partyId, pools };
    const receipt = { templateId: templates.attestation.id, contractId: 'receipt-cid',
      signatories: ['operator'], observers: [partyId], createArgument: receiptArguments };
    // The submit response has grants but omits the receipt. Its outcome must be recovered from the ledger.
    const ledgerSubmit = vi.spyOn(ledger, 'submit').mockImplementation((_actAs, _readAs, _commands, opts) =>
      Promise.resolve({ commandId: opts?.commandId, updateId: 'issuance-update', events: grantEvents.filter((e) => e.CreatedEvent) }));
    expect((await submit(preparationId)).json<Onboarding>()).toMatchObject({ status: 'LEDGER_UNRESOLVED', ledgerSteps: [] });
    const [commandId] = issuance.issue.mock.calls[0] ?? [];
    const transactionPage = (receipts: object[]) => ({
      lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 105,
      updates: [{ update: { Transaction: { value: { commandId, updateId: 'issuance-update',
        events: [...receipts.map((CreatedEvent) => ({ CreatedEvent })), ...grantEvents] } } } }],
    });
    prunedOffset = 104;
    history.push(
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 105, updates: [] },
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 104, updates: [] },
    );
    vi.mocked(catalogue.delegatedPools).mockResolvedValue([]);
    await expect(onboardingLedger.issue('older-command', 100, 'operator', partyId, pools))
      .rejects.toMatchObject({ code: 'ISSUANCE_HISTORY_UNAVAILABLE' });
    // An orphaned ledger response must resume the same command after a process restart.
    await app.close();
    await startApp();
    expect((await mine()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
    // A prior grant-only transaction with the same command prevents even an explicit resubmission.
    history.push(transactionPage([]));
    expect((await retry(preparationId)).json<Onboarding>()).toMatchObject({ status: 'LEDGER_UNRESOLVED', ledgerSteps: [] });
    for (const invalid of [
      [receipt, receipt], [{ ...receipt, templateId: 'old-package:KycAttestation:KycAttestation' }],
      [{ ...receipt, signatories: ['dvv'] }], [{ ...receipt, observers: [partyId, 'unrelated'] }],
      [{ ...receipt, createArgument: { ...receiptArguments, pools: [pools[0], pools[0]] } }],
    ]) {
      history.push(transactionPage(invalid));
      expect((await mine()).json<Onboarding>()).toMatchObject({ status: 'LEDGER_UNRESOLVED', ledgerSteps: [] });
    }
    expect(ledgerSubmit).toHaveBeenCalledTimes(1);
    history.push(transactionPage([receipt]));
    const completed = (await mine()).json<Onboarding>();
    expect(completed.status).toBe('COMPLETED');
    expect(completed.party).toMatchObject({ partyId, confirmed: true });
    expect(completed.kycResult).toBe('PASS');
    const expectedSteps = [
      { key: 'attestation', issuer: 'operator', contractId: receipt.contractId },
      ...pools.map((poolId) => ({ key: 'access:' + poolId, issuer: 'dvv', contractId: poolId + '-cid' })),
    ].map((step) => ({ ...step, status: 'CONFIRMED', updateId: 'issuance-update', commandId }));
    expect(completed.ledgerSteps).toEqual(expectedSteps);
    expect((await request(trader, 'GET', '/v1/me')).json()).toMatchObject({ partyId });
    // The previous version stored completed grants without a KYC receipt.
    const historicalGrants = expectedSteps.slice(1);
    await db.updateTable('onboardings').set({ ledger_steps: JSON.stringify(historicalGrants) })
      .where('id', '=', id).execute();
    expect((await mine()).json()).toEqual({ ...completed, ledgerSteps: historicalGrants });
    expect(issuance.issue.mock.calls.map((call) => call[0])).toEqual([commandId, commandId]);
    const first = issuance.issue.mock.calls[0]?.slice(0, 5);
    expect(first).toEqual([expect.any(String), 100, 'operator', partyId, pools]);
    expect(issuance.recover.mock.calls).toContainEqual([commandId, 104, 'operator', partyId, pools]);
    expect(ledgerSubmit).toHaveBeenCalledExactlyOnceWith(['operator'], ['dvv'], [
      { CreateCommand: { templateId: templates.attestation.id, createArguments: receiptArguments } },
      ...pools.map((poolId) => ({ ExerciseCommand: {
        templateId: templates.delegation.id, contractId: 'delegation', choice: 'VenueDelegation_GrantPoolAccess',
        choiceArgument: { configCid: poolId + '-config', trader: partyId },
      } })),
    ], { commandId, deduplicationOffset: 104 });
    expect(parties.allocate).toHaveBeenCalledTimes(1);
  });

  it('requires the new operator to review a transferred pool and keeps the proven trader party', async () => {
    const { id, mine, partyId, prepare, submit } = await approvedSigner('handover-trader');
    const preparationId = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.confirmed.mockResolvedValue(true);
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(catalogue.operatorLedger, 'ledgerEnd').mockResolvedValue(100);
    vi.spyOn(catalogue.operatorLedger, 'primaryParty').mockResolvedValue('operator');
    vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(null);
    const ledgerSubmit = vi.spyOn(catalogue.operatorLedger, 'submit');
    issuance.issue.mockImplementationOnce((...args) => onboardingLedger.issue(...args));
    expect((await submit(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'AWAITING_REVIEW', review: null, party: { partyId, confirmed: true }, ledgerSteps: [],
    });
    const successor = await authenticate(db, issuer, 'successor', 'Successor');
    await db.updateTable('accounts').set({ role: 'OPERATOR', party_id: 'new-operator' }).where('id', '=', successor.id).execute();
    operatorPools.mockResolvedValueOnce(null);
    expect((await review('operator', id, APPROVE)).statusCode).toBe(403);
    expect((await review('successor', id, APPROVE)).statusCode).toBe(200);
    issuance.issue.mockResolvedValueOnce({
      updateId: 'reviewed-grant', attestationId: 'new-operator-receipt',
      grants: [{ issuer: 'dvv', poolId: 'operator-pool', contractId: 'granted' }],
    });
    expect((await mine()).json<Onboarding>()).toMatchObject({
      status: 'COMPLETED', party: { partyId }, review: { reviewedBy: successor.id },
      ledgerSteps: [
        { key: 'attestation', contractId: 'new-operator-receipt', issuer: 'new-operator', updateId: 'reviewed-grant' },
        { contractId: 'granted', updateId: 'reviewed-grant', issuer: 'dvv' },
      ],
    });
    expect(issuance.issue.mock.calls.map((call) => call[2])).toEqual(['operator', 'new-operator']);
    expect(ledgerSubmit).not.toHaveBeenCalled();
  });

  it('releases rejected preparations but preserves an ambiguous signature until its owner explicitly retries', async () => {
    const { mine, prepare, submit, retry } = await approvedSigner('retry-trader');
    const first = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.confirmed.mockResolvedValue(false);
    const denied = new HttpError(403, 'Allocation was denied', 'PARTY_ALLOCATION_REJECTED');
    parties.allocate.mockRejectedValueOnce(denied);
    expect((await submit(first)).json<Onboarding>().status).toBe('PARTY_REJECTED');
    expect((await mine()).json<Onboarding>().status).toBe('PARTY_REJECTED');
    expect(parties.allocate).toHaveBeenCalledTimes(1);

    const next = (await prepare()).json<Onboarding>().party?.preparationId;
    expect(next).toBeTypeOf('string');
    expect(next).not.toBe(first);
    expect((await submit(first)).statusCode).toBe(409);
    parties.allocate.mockRejectedValueOnce(new Error('Response lost'));
    expect((await submit(next)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect((await mine()).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect(parties.allocate).toHaveBeenCalledTimes(2);
    parties.confirmed.mockRejectedValueOnce(new HttpError(503, 'Package vetting is pending', 'PARTY_ALLOCATION_UNCONFIRMED'));
    expect((await retry(next)).json<Onboarding>().status).toBe('PARTY_UNRESOLVED');
    expect(parties.allocate).toHaveBeenCalledTimes(2);
    parties.allocate.mockRejectedValueOnce(denied);
    expect((await retry(next)).json<Onboarding>()).toMatchObject({ status: 'PARTY_UNRESOLVED', party: { preparationId: next } });
    expect(parties.allocate.mock.calls[2]?.[2]).toBe(parties.allocate.mock.calls[1]?.[2]);
    parties.confirmed.mockRejectedValueOnce(new HttpError(409, 'Wallet topology differs', 'PARTY_TOPOLOGY_CHANGED'));
    expect((await mine()).json<Onboarding>().status).toBe('PARTY_CONFLICT');
    expect((await mine()).json<Onboarding>().status).toBe('PARTY_CONFLICT');
    expect(parties.allocate).toHaveBeenCalledTimes(3);
    expect(issuance.issue).not.toHaveBeenCalled();
  });

  it('serves profiles while eight simultaneous allocations are waiting on Canton', async () => {
    const count = 8; // The application database pool has eight connections.
    const submitters = [];
    for (let i = 0; i < count; i++) {
      const signer = await approvedSigner(`slow-trader-${String(i)}`);
      const id = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      submitters.push(() => signer.submit(id));
    }
    const blocked = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    parties.confirmed.mockResolvedValue(false);
    parties.allocate.mockImplementation(async () => {
      if (parties.allocate.mock.calls.length === count) blocked.resolve(undefined);
      await release.promise;
      throw new HttpError(403, 'Allocation was denied', 'PARTY_ALLOCATION_REJECTED');
    });
    const submitted = Promise.all(submitters.map((submit) => submit()));
    try {
      expect(await Promise.race([blocked.promise.then(() => true), delay(2000, false, { ref: false })])).toBe(true);
      const profile = await Promise.race([
        request('other-trader', 'GET', '/v1/me'),
        delay(2000, null, { ref: false }),
      ]);
      expect(profile?.statusCode).toBe(200);
    } finally {
      release.resolve(undefined);
      await submitted;
    }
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
    operatorPools.mockResolvedValueOnce(null);
    expect((await request('operator', 'GET', '/v1/pools')).json()).toEqual([]);
    operatorPools.mockResolvedValueOnce(null);
    expect((await request('operator', 'GET', '/v1/admin/onboardings')).statusCode).toBe(403);
    operatorPools.mockResolvedValueOnce(null);
    expect((await review('operator', onboarding.id, REJECT)).statusCode).toBe(403);
    operatorPools.mockResolvedValueOnce([]);
    const rejected = await review('operator', onboarding.id, REJECT);
    expect(rejected.statusCode).toBe(200);
    expect((await review('operator', onboarding.id, REJECT)).json()).toEqual(rejected.json());
    operatorPools.mockResolvedValueOnce(null);
    expect((await review('operator', onboarding.id, REJECT)).statusCode).toBe(403);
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
