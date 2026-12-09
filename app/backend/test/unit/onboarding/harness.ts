import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Onboarding, PartyChallenge, PoolSummary } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { FaucetLedger } from '../../../src/faucet/faucet-ledger.js';
import type { ExternalParties } from '../../../src/onboarding/external-parties.js';
import { onboardingLedger, type OnboardingLedger } from '../../../src/onboarding/onboarding-ledger.js';
import { findOrCreateAccount } from '../../../src/iam/store.js';
import { createDatabase, type Db } from '../../../src/platform/database.js';
import type { OperatorPoolsResult } from '../../../src/venue/pools.js';
import { createApp } from '../../../src/platform/server.js';

const connectionString = process.env.DEX_TEST_DATABASE_URL;
/** Suites that need PostgreSQL are skipped locally without a database and always run in CI. */
export const hasDatabase = Boolean(connectionString) || process.env.CI === 'true';

export const APPROVE = { decision: 'APPROVED', approvedPoolIds: ['operator-pool'], partyHint: null };
export const REJECT = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };

export function createReviewablePool(poolId: string): PoolSummary {
  return {
    poolId,
    name: 'BASE/QUOTE',
    baseSymbol: 'BASE',
    quoteSymbol: 'QUOTE',
    baseDecimals: 10,
    quoteDecimals: 10,
    hasPoolAccess: true,
    spotPrice: null,
    lpSymbol: `lp:${poolId}`,
    lpAdmin: 'dvv',
    reserves: null,
  };
}

/** What the pools lookup answers for an operator whose delegation covers these pools. */
export const createDelegated = (poolIds: readonly string[]): OperatorPoolsResult => ({
  outcome: 'delegated',
  pools: poolIds.map(createReviewablePool),
});
export const NOT_DELEGATED: OperatorPoolsResult = { outcome: 'not-delegated' };

/** The pool grant the fake ledger issues for a pool. */
export const createGrantFor = (poolId: string) => ({ issuer: 'dvv', poolId, contractId: `${poolId}-grant` });

/** A subject for one case of a table test, so that each case applies with its own account. */
export const toSubject = (prefix: string, label: string) => `${prefix}-${label.replaceAll(' ', '-')}`;

export function createDocument(changes: object = {}) {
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

/**
 * Drives the backend with injected HTTP requests and a private PostgreSQL schema.
 * Tests control the Canton responses through `parties`, `ledger` and `faucet`.
 * The account `operator` is bound to the party `operator`. Every other subject is created as a trader on first use.
 */
export function useOnboardingApp() {
  const issuer = 'https://onboarding.test';
  const schema = `onboarding_${randomUUID().replaceAll('-', '')}`;
  const loadOperatorPools = vi.fn<() => Promise<OperatorPoolsResult>>();
  const listTraderPools = vi.fn<() => Promise<PoolSummary[]>>();
  const parties = {
    enableUser: vi.fn<ExternalParties['enableUser']>(),
    prepare: vi.fn<ExternalParties['prepare']>(),
    allocate: vi.fn<ExternalParties['allocate']>(),
    isRegistered: vi.fn<ExternalParties['isRegistered']>(),
  };
  const ledger = {
    pingTemplateId: onboardingLedger.pingTemplateId,
    isReviewTransferred: vi.fn<OnboardingLedger['isReviewTransferred']>(),
    loadPingContext: vi.fn<OnboardingLedger['loadPingContext']>(),
    admitParty: vi.fn<OnboardingLedger['admitParty']>(),
    hasPing: vi.fn<OnboardingLedger['hasPing']>(),
    loadLedgerEnd: vi.fn<OnboardingLedger['loadLedgerEnd']>(),
    issue: vi.fn<OnboardingLedger['issue']>(),
    recover: vi.fn<OnboardingLedger['recover']>(),
  };
  const faucet = {
    loadFaucet: vi.fn<FaucetLedger['loadFaucet']>(),
    issueGrant: vi.fn<FaucetLedger['issueGrant']>(),
    prepareClaim: vi.fn<FaucetLedger['prepareClaim']>(),
    executeClaim: vi.fn<FaucetLedger['executeClaim']>(),
    listBalances: vi.fn<FaucetLedger['listBalances']>(),
    listLinkedBalances: vi.fn<FaucetLedger['listLinkedBalances']>(),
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
    app = await createApp({
      db,
      issuer,
      jwks: keys,
      loadOperatorPools,
      listTraderPools,
      parties,
      ledger,
      faucet,
    });
  }

  beforeAll(async () => {
    if (!connectionString && !process.env.PGPORT) throw new Error('PostgreSQL service port is missing in CI');
    const administrator = createDatabase({ connectionString }, (error) => {
      throw error;
    });
    cleanup.push(() => administrator.destroy());
    const ddl = await readFile(new URL('../../../db/schema.sql', import.meta.url), 'utf8');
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
    for (const close of cleanup.toReversed()) await close();
  });

  // Every test starts from the same Canton behaviour: nothing is registered and nothing is issued.
  beforeEach(() => {
    vi.restoreAllMocks();
    const boundaries = [...Object.values(parties), ...Object.values(ledger), ...Object.values(faucet)];
    for (const mock of [loadOperatorPools, listTraderPools, ...boundaries]) {
      if (vi.isMockFunction(mock)) mock.mockReset();
    }
    ledger.isReviewTransferred.mockResolvedValue(true);
    ledger.admitParty.mockResolvedValue({ synchronizerId: 'sync', hosting: 'venue' });
    loadOperatorPools.mockResolvedValue(createDelegated(['operator-pool']));
    listTraderPools.mockResolvedValue([]);
    parties.enableUser.mockResolvedValue(undefined);
    parties.isRegistered.mockResolvedValue(false);
    ledger.loadLedgerEnd.mockResolvedValue(100);
  });

  async function createToken(subject: string) {
    return new SignJWT({ name: `Display ${subject}`, roles: ['OPERATOR'] })
      .setProtectedHeader({ alg: 'RS256', kid: 'onboarding-test' })
      .setIssuer(issuer)
      .setSubject(subject)
      .setAudience('backend')
      .setExpirationTime('5m')
      .sign(privateKey);
  }

  async function request(subject: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) {
    return app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${await createToken(subject)}` },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  function review(subject: string, onboardingId: string, payload: object) {
    return request(subject, 'POST', `/v1/admin/onboardings/${onboardingId}/review`, payload);
  }

  const application = { legalName: 'Browser Trader', countryCode: 'AR', documents: [createDocument()] };

  async function apply(subject: string): Promise<Onboarding> {
    const response = await request(subject, 'POST', '/v1/onboardings', application);
    expect(response.statusCode).toBe(201);
    return response.json<Onboarding>();
  }

  /**
   * Applies as `trader`, has the operator approve `pools`, and returns the trader's wallet calls.
   * Canton will prepare `partyId` for the trader's key, by default a party named after the trader.
   */
  async function approveSigner(trader: string, pools = APPROVE.approvedPoolIds, partyId?: string) {
    const { id } = await apply(trader);
    const partyHint = 'dex_' + trader.replaceAll('-', '_');
    loadOperatorPools.mockResolvedValueOnce(createDelegated(pools));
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
      loadOwnOnboarding: () => request(trader, 'GET', '/v1/onboardings/mine'),
      prepare: () => request(trader, 'POST', `${route}/prepare`, { publicKey }),
      submit: (preparationId: string | undefined, as = trader, hash = challenge) =>
        request(as, 'POST', `${route}/submit`, { preparationId, signature: signHash(hash) }),
      retry: (preparationId: string | undefined) => request(trader, 'POST', `${route}/submit`, { preparationId }),
    };
  }

  /** An approved trader whose CIP-0103 party the DEX linked through a Ping. */
  async function linkTrader(trader: string, poolId: string) {
    const { id } = await apply(trader);
    loadOperatorPools.mockResolvedValueOnce(createDelegated([poolId]));
    expect((await review('operator', id, { ...APPROVE, approvedPoolIds: [poolId] })).statusCode).toBe(200);
    const partyId = trader + '::participant-namespace';
    ledger.loadPingContext.mockResolvedValue({ operator: 'operator', beginOffset: 100 });
    ledger.hasPing.mockResolvedValue(true);
    ledger.issue.mockResolvedValue({
      updateId: 'grant-update',
      grants: [{ poolId, contractId: 'access', issuer: 'dvv' }],
    });
    const route = `/v1/onboardings/${id}/party`;
    const { preparationId } = (await request(trader, 'POST', route + '/challenge', { partyId })).json<PartyChallenge>();
    expect((await request(trader, 'POST', route + '/confirm', { preparationId })).statusCode).toBe(200);
    return partyId;
  }

  /** An approved trader whose party Canton has registered and granted pool access. */
  async function registerSigner(trader: string) {
    const signer = await approveSigner(trader);
    const prepared = (await signer.prepare()).json<Onboarding>();
    parties.isRegistered.mockResolvedValue(true);
    ledger.issue.mockResolvedValue({
      updateId: 'update',
      grants: [{ poolId: 'operator-pool', contractId: 'access', issuer: 'dvv' }],
    });
    expect((await signer.submit(prepared.party?.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
    return signer;
  }

  return {
    issuer,
    loadOperatorPools,
    listTraderPools,
    parties,
    ledger,
    faucet,
    application,
    request,
    review,
    apply,
    approveSigner,
    registerSigner,
    linkTrader,
    /** Requests without a bearer token, or with a raw Authorization header. */
    requestAnonymously: (method: 'GET' | 'POST' | 'PUT', url: string, authorization?: string) =>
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
