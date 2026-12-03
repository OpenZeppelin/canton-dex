import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Onboarding, PoolSummary } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { FaucetLedger } from '../../src/faucet/faucet-ledger.js';
import type { ExternalParties } from '../../src/onboarding/external-parties.js';
import { Ledger } from '../../src/canton/ledger.js';
import { onboardingLedger, type OnboardingLedger } from '../../src/onboarding/onboarding-ledger.js';
import { findOrCreateAccount } from '../../src/iam/store.js';
import { createDatabase, type Db } from '../../src/platform/database.js';
import { createApp } from '../../src/platform/server.js';

const connectionString = process.env.DEX_TEST_DATABASE_URL;
/** Suites that need PostgreSQL are skipped locally without a database and always run in CI. */
export const hasDatabase = Boolean(connectionString) || process.env.CI === 'true';

export type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
export const APPROVE = { decision: 'APPROVED', approvedPoolIds: ['operator-pool'], partyHint: null };
export const REJECT = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };
export const actAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });
export const readAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });
export const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};

export function document(changes: object = {}) {
  return {
    id: randomUUID(),
    category: 'IDENTITY',
    fileName: 'identity.pdf',
    mediaType: 'application/pdf',
    sizeBytes: 1024,
    simulated: true,
    ...changes,
  };
}

/** A Ledger whose SDK is initialized against a stubbed provider; the caller then stubs the calls it expects. */
export async function ledgerReader() {
  const userId = 'operator-user';
  const ledger = new Ledger('http://ledger.test', {
    configUrl: new URL('http://auth.test/discovery'),
    userId,
    clientId: 'operator',
    clientSecret: 'local',
  });
  const request = vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
    if (params.resource === '/v2/authenticated-user') return Promise.resolve({ user: { id: userId } });
    if (params.resource === '/v2/state/connected-synchronizers')
      return Promise.resolve({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
    throw new Error(`Unexpected SDK initialization request: ${params.resource}`);
  });
  await ledger.sdk();
  request.mockReset();
  return ledger;
}

/**
 * Runs the real API against a private PostgreSQL schema. Canton is replaced at its boundaries:
 * `parties` (party registration), `issuance` (pool grants) and `faucet` (test tokens). The account
 * `operator` is an operator bound to the party `operator`; every other subject is created as a
 * trader on first use.
 */
export function useOnboardingApp() {
  const issuer = 'https://onboarding.test';
  const schema = `onboarding_${randomUUID().replaceAll('-', '')}`;
  const operatorPools = vi.fn<() => Promise<PoolSummary[] | null>>();
  const parties = {
    enableUser: vi.fn<ExternalParties['enableUser']>(),
    prepare: vi.fn<ExternalParties['prepare']>(),
    allocate: vi.fn<ExternalParties['allocate']>(),
    isRegistered: vi.fn<ExternalParties['isRegistered']>(),
  };
  const issuance = {
    pingTemplateId: onboardingLedger.pingTemplateId,
    reviewTransferred: vi.fn<OnboardingLedger['reviewTransferred']>(),
    pingContext: vi.fn<OnboardingLedger['pingContext']>(),
    admitParty: vi.fn<OnboardingLedger['admitParty']>(),
    hasPing: vi.fn<OnboardingLedger['hasPing']>(),
    ledgerEnd: vi.fn<OnboardingLedger['ledgerEnd']>(),
    issue: vi.fn<OnboardingLedger['issue']>(),
    recover: vi.fn<OnboardingLedger['recover']>(),
  };
  const faucet = {
    read: vi.fn<FaucetLedger['read']>(),
    issueGrant: vi.fn<FaucetLedger['issueGrant']>(),
    prepareClaim: vi.fn<FaucetLedger['prepareClaim']>(),
    executeClaim: vi.fn<FaucetLedger['executeClaim']>(),
    balances: vi.fn<FaucetLedger['balances']>(),
  };
  const cleanup: (() => Promise<void>)[] = [];
  let db: Db;
  let app: FastifyInstance;
  let privateKey: CryptoKey;
  let keys: ReturnType<typeof createLocalJWKSet>;

  async function startApp() {
    db = createDatabase({ connectionString, options: `-c search_path=${schema}` }, (error) => {
      throw error;
    });
    app = await createApp({ db, issuer, jwks: keys, operatorPools, parties, ledger: issuance, faucet });
  }

  beforeAll(async () => {
    if (!connectionString && !process.env.PGPORT) throw new Error('PostgreSQL service port is missing in CI');
    const administrator = createDatabase({ connectionString }, (error) => {
      throw error;
    });
    cleanup.push(() => administrator.destroy());
    const ddl = await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8');
    await administrator.transaction().execute(async (trx) => {
      await trx.schema.createSchema(schema).execute();
      await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(trx);
      await sql.raw(ddl).execute(trx);
    });
    cleanup.push(() => administrator.schema.dropSchema(schema).cascade().execute());
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'onboarding-test' }] });
    await startApp();
    cleanup.push(() => app.close());
    const operator = await findOrCreateAccount(db, issuer, 'operator', 'Operator');
    await db
      .updateTable('accounts')
      .set({ role: 'OPERATOR', party_id: 'operator' })
      .where('id', '=', operator.id)
      .execute();
  });

  afterAll(async () => {
    for (const close of cleanup.reverse()) await close();
  });

  // Every test starts from the same Canton behaviour: nothing is registered and nothing is issued.
  beforeEach(() => {
    vi.restoreAllMocks();
    const boundaries = [...Object.values(parties), ...Object.values(issuance), ...Object.values(faucet)];
    for (const mock of [operatorPools, ...boundaries]) {
      if (vi.isMockFunction(mock)) mock.mockReset();
    }
    issuance.reviewTransferred.mockResolvedValue(true);
    issuance.admitParty.mockResolvedValue({ synchronizerId: 'sync', hosting: 'venue' });
    operatorPools.mockResolvedValue([{ poolId: 'operator-pool', name: 'Operator pool' }]);
    parties.enableUser.mockResolvedValue(undefined);
    parties.isRegistered.mockResolvedValue(false);
    issuance.ledgerEnd.mockResolvedValue(100);
  });

  async function token(subject: string) {
    return new SignJWT({ name: `Display ${subject}`, roles: ['OPERATOR'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'onboarding-test' })
      .setIssuer(issuer)
      .setSubject(subject)
      .setAudience('backend')
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  async function request(subject: string, method: 'GET' | 'POST', url: string, payload?: object) {
    return app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${await token(subject)}` },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  function review(subject: string, onboardingId: string, payload: object) {
    return request(subject, 'POST', `/v1/admin/onboardings/${onboardingId}/review`, payload);
  }

  const application = { legalName: 'Browser Trader', countryCode: 'AR', documents: [document()] };

  async function apply(subject: string): Promise<Onboarding> {
    const response = await request(subject, 'POST', '/v1/onboardings', application);
    expect(response.statusCode).toBe(201);
    return response.json<Onboarding>();
  }

  /**
   * Applies as `trader`, has the operator approve `pools`, and returns the trader's wallet calls.
   * Canton will prepare `partyId` for the trader's key, by default a party named after the trader.
   */
  async function approvedSigner(trader: string, pools = APPROVE.approvedPoolIds, partyId?: string) {
    const { id } = await apply(trader);
    const partyHint = 'dex_' + trader.replaceAll('-', '_');
    operatorPools.mockResolvedValueOnce(pools.map((poolId) => ({ poolId, name: poolId })));
    expect((await review('operator', id, { ...APPROVE, approvedPoolIds: pools, partyHint })).statusCode).toBe(200);
    const key = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const challenge = Buffer.concat([Buffer.from([0x12, 0x20]), randomBytes(32)]);
    const publicKey = key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    partyId ??= partyHint + '::participant-namespace';
    parties.prepare.mockResolvedValue({
      publicKey,
      partyId,
      multiHash: challenge.toString('base64'),
      publicKeyFingerprint: 'signing-key',
      participantId: 'participant',
      synchronizerId: 'sync',
      topologyTransactions: ['dG9wb2xvZ3k='],
    });
    const route = `/v1/onboardings/${id}/party`;
    const signHash = (hash: Buffer) => sign('sha256', hash, key.privateKey).toString('base64');
    return {
      id,
      partyId,
      publicKey,
      signHash,
      mine: () => request(trader, 'GET', '/v1/onboardings/mine'),
      prepare: () => request(trader, 'POST', `${route}/prepare`, { publicKey }),
      submit: (preparationId: string | undefined, as = trader, hash = challenge) =>
        request(as, 'POST', `${route}/submit`, { preparationId, signature: signHash(hash) }),
      retry: (preparationId: string | undefined) => request(trader, 'POST', `${route}/submit`, { preparationId }),
    };
  }

  /** An approved trader whose party Canton has registered and granted pool access. */
  async function registeredSigner(trader: string) {
    const signer = await approvedSigner(trader);
    const prepared = (await signer.prepare()).json<Onboarding>();
    parties.isRegistered.mockResolvedValue(true);
    issuance.issue.mockResolvedValue({
      updateId: 'update',
      grants: [{ poolId: 'operator-pool', contractId: 'access', issuer: 'dvv' }],
    });
    expect((await signer.submit(prepared.party?.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
    return signer;
  }

  return {
    issuer,
    operatorPools,
    parties,
    issuance,
    faucet,
    application,
    request,
    review,
    apply,
    approvedSigner,
    registeredSigner,
    /** Requests without a bearer token, or with a raw Authorization header. */
    anonymous: (method: 'GET' | 'POST', url: string, authorization?: string) =>
      app.inject({ method, url, ...(authorization ? { headers: { authorization } } : {}) }),
    /** Closes the server and its pool, then starts a new one on the same schema. */
    async restart() {
      await app.close();
      await startApp();
    },
    get db() {
      return db;
    },
  };
}
