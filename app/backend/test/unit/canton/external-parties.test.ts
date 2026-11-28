import { setImmediate } from 'node:timers/promises';
import { PreparedTransaction } from '@canton-network/core-ledger-proto';
import {
  prepareWalletTransaction,
  executeWalletTransaction,
  walletTransactionCompletion,
} from '../../../src/venue/workflow.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDexLedgerUser } from '../../../src/iam/ledger-user.js';
import { externalParties } from '../../../src/onboarding/external-parties.js';
import * as onboardingStore from '../../../src/onboarding/store.js';
import { ensureWalletUser } from '../../../src/onboarding/workflow.js';
import * as ledgerModule from '../../../src/canton/ledger.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as partyTopology from '../../../src/onboarding/party-topology.js';
import * as catalogue from '../../../src/venue/pools.js';
import type { Caller } from '../../../src/iam/authentication.js';
import { dexIdentityProviderId } from '../../../src/platform/config.js';
import { createDatabase } from '../../../src/platform/database.js';
import { registration, walletKey, walletSignature } from './topology-fixture.js';

/** Maps each METHOD and resource to a fixed reply or a function of the request arguments. */
type Routes = Record<string, unknown>;

/** A Ledger API that answers only the listed `METHOD resource` routes and fails on any other call. */
function fakeLedger(routes: Routes) {
  const method = (name: string) =>
    vi.fn((resource: string, args: object = {}) => {
      const reply = routes[`${name} ${resource}`];
      if (reply === undefined) return Promise.reject(new Error(`Unexpected ${name} ${resource}`));
      return Promise.resolve().then(() =>
        typeof reply === 'function' ? (reply as (args: object) => unknown)(args) : reply,
      );
    });
  const transport = { get: method('GET'), post: method('POST'), patch: method('PATCH') };
  const ledger = new ledgerModule.Ledger('http://ledger.test', catalogue.operatorLedger.identity);
  vi.spyOn(ledger.provider, 'request').mockImplementation(
    ({ method, params: { requestMethod, resource, ...args } }) => {
      expect(method).toBe('ledgerApi');
      if (requestMethod === 'get' || requestMethod === 'post' || requestMethod === 'patch')
        return transport[requestMethod](resource, args);
      throw new Error(`Unexpected ${requestMethod} ${resource}`);
    },
  );
  return { api: ledger.api, transport };
}

describe('interactive wallet submission', () => {
  const partyId = 'trader::key';
  const synchronizerId = 'sync::key';
  const userId = 'trader-user';
  const commandId = 'command-1';
  const submissionId = 'submission-1';
  const receipt = { updateId: 'update-1', completionOffset: 123 };
  const encoded = (actAs: string[], sync: string) =>
    Buffer.from(
      PreparedTransaction.toBinary(
        PreparedTransaction.create({ metadata: { synchronizerId: sync, submitterInfo: { actAs, commandId } } }),
      ),
    ).toString('base64');
  const prepared = {
    preparedTransaction: encoded([partyId], synchronizerId + '::37-0'),
    preparedTransactionHash: 'dHhoYXNo',
    hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
  } as const;
  const signed = { ...prepared, partyId, synchronizerId, submissionId, signature: 'U0lH', fingerprint: 'key' };
  const completion = {
    userId,
    actAs: [partyId],
    synchronizerTime: { synchronizerId: synchronizerId + '::37-0' },
    submissionId,
    offset: receipt.completionOffset,
    updateId: receipt.updateId,
  };

  it('uses only the bound party for disclosures and the prepared scheme for a DER signature', async () => {
    const prepare = '/v2/interactive-submission/prepare';
    const execute = '/v2/interactive-submission/executeAndWait';
    const { api, transport } = fakeLedger({ ['POST ' + prepare]: prepared, ['POST ' + execute]: receipt });
    const templateId = 'a'.repeat(64) + ':Canton.Internal.Ping:Ping';
    const commands = [
      {
        ExerciseCommand: { templateId, contractId: 'target', choice: 'AbortPing', choiceArgument: { anyone: partyId } },
      },
    ];
    const disclosedContracts = [{ templateId, contractId: 'target', createdEventBlob: 'QUJD', synchronizerId }];
    await expect(
      prepareWalletTransaction(api, userId, { partyId, synchronizerId, commandId, commands, disclosedContracts }),
    ).resolves.toEqual(prepared);
    expect(transport.post).toHaveBeenCalledWith(prepare, {
      body: {
        userId,
        actAs: [partyId],
        readAs: [],
        synchronizerId,
        commandId,
        commands,
        disclosedContracts,
        packageIdSelectionPreference: [],
        prefetchContractKeys: [],
      },
    });
    await expect(executeWalletTransaction(api, userId, signed)).resolves.toEqual(receipt);
    expect(transport.post).toHaveBeenCalledWith(execute, {
      body: {
        userId,
        submissionId,
        preparedTransaction: prepared.preparedTransaction,
        hashingSchemeVersion: prepared.hashingSchemeVersion,
        deduplicationPeriod: { Empty: {} },
        partySignatures: {
          signatures: [
            {
              party: partyId,
              signatures: [
                {
                  signature: signed.signature,
                  signedBy: signed.fingerprint,
                  format: 'SIGNATURE_FORMAT_DER',
                  signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
                },
              ],
            },
          ],
        },
      },
    });
  });

  it.each([
    encoded([partyId, 'foreign'], synchronizerId),
    encoded([partyId], 'other-sync::37-0'),
    encoded([partyId], synchronizerId + '::not-a-version-0'),
    'bad-data',
  ])('refuses a preparation that cannot be scoped to the bound trader', async (preparedTransaction) => {
    const { api, transport } = fakeLedger({});
    await expect(executeWalletTransaction(api, userId, { ...signed, preparedTransaction })).rejects.toMatchObject({
      status: 400,
    });
    expect(transport.post).not.toHaveBeenCalled();
  });

  it.each([
    [{ acceptedCompletion: completion }, { status: 'confirmed', ...receipt }],
    [{ lastRejectedCompletions: [completion] }, { status: 'rejected' }],
    [{ lastRejectedCompletions: [{ ...completion, submissionId: 'old' }] }, { status: 'pending' }],
    [{ acceptedCompletion: { ...completion, actAs: ['other'] } }, { status: 'pending' }],
    [() => Promise.reject(cantonError({ code: 'COMPLETION_NOT_FOUND' })), { status: 'pending' }],
  ])('resolves only a correlated completion on this participant', async (response, expected) => {
    const path = '/v2/commands/completion-by-hash';
    const { api, transport } = fakeLedger({ ['POST ' + path]: response });
    await expect(
      walletTransactionCompletion(api, userId, {
        ...signed,
        preparedTransactionHash: prepared.preparedTransactionHash,
      }),
    ).resolves.toEqual(expected);
    expect(transport.post).toHaveBeenCalledExactlyOnceWith(path, {
      body: { transactionHash: prepared.preparedTransactionHash },
    });
  });
});

const trader: Caller = {
  account: {
    id: 'account-1',
    issuer: 'https://login.test/realms/Dex',
    subject: 'trader-subject',
    displayName: 'Trader',
    role: 'TRADER',
  },
  accessToken: 'trader-token',
};
const SYNCHRONIZER = 'global-domain::1220bb';
const DEX_PACKAGE = 'dex-package-id';
const canActAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });
const cantonError = (fields: object) => Object.assign(new Error('Canton error'), fields);

let traderTransport: ReturnType<typeof fakeLedger>['transport'];
let operatorTransport: ReturnType<typeof fakeLedger>['transport'];

function connect(traderRoutes: Routes, operatorRoutes: Routes = {}) {
  const traderLedger = fakeLedger(traderRoutes);
  const operatorLedger = fakeLedger(operatorRoutes);
  traderTransport = traderLedger.transport;
  operatorTransport = operatorLedger.transport;
  const forCaller = vi.spyOn(ledgerModule, 'ledgerForCaller').mockReturnValue(traderLedger.api);
  vi.spyOn(catalogue.operatorLedger, 'api', 'get').mockReturnValue(operatorLedger.api);
  vi.spyOn(catalogue.operatorLedger, 'primaryParty').mockResolvedValue('operator::1220');
  return forCaller;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(packageManifest, 'packages').mockResolvedValue({ dexId: DEX_PACKAGE } as packageManifest.Packages);
});

describe('enabling a trader', () => {
  it('creates the Ledger API user as the operator service, without rights or a party', async () => {
    connect({}, { 'POST /v2/users': ({ body }: { body: { user: object } }) => ({ user: body.user }) });
    await externalParties.enableUser(trader);
    expect(operatorTransport.post).toHaveBeenCalledExactlyOnceWith('/v2/users', {
      body: { user: { id: 'trader-subject', identityProviderId: dexIdentityProviderId }, rights: [] },
    });
    expect(traderTransport.post).not.toHaveBeenCalled();
  });

  it('accepts an existing active user and refuses deactivated or foreign identities', async () => {
    const existing = { id: 'trader-subject', identityProviderId: dexIdentityProviderId };
    for (const code of ['USER_ALREADY_EXISTS', 6]) {
      const { api, transport } = fakeLedger({
        'POST /v2/users': () => Promise.reject(cantonError({ code })),
        'GET /v2/users/{user-id}': { user: existing },
      });
      await expect(ensureDexLedgerUser(api, 'trader-subject')).resolves.toBeUndefined();
      expect(transport.get).toHaveBeenCalledWith('/v2/users/{user-id}', {
        path: { 'user-id': 'trader-subject' },
        query: { 'identity-provider-id': dexIdentityProviderId },
      });
    }
    for (const user of [
      { ...existing, isDeactivated: true },
      { ...existing, identityProviderId: '' },
      { ...existing, id: 'someone-else' },
    ]) {
      const { api } = fakeLedger({
        'POST /v2/users': () => Promise.reject(cantonError({ code: 'USER_ALREADY_EXISTS' })),
        'GET /v2/users/{user-id}': { user },
      });
      await expect(ensureDexLedgerUser(api, 'trader-subject')).rejects.toThrow(
        'does not match the active DEX identity',
      );
    }
  });

  const walletIdentity = { id: trader.account.subject, identityProviderId: dexIdentityProviderId };
  const returningUser = { ...walletIdentity, primaryParty: 'existing::1220' };
  function connectExistingUser(user: object) {
    connect(
      {},
      {
        'POST /v2/users': () => Promise.reject(cantonError({ code: 'USER_ALREADY_EXISTS' })),
        'GET /v2/users/{user-id}': { user },
      },
    );
  }

  it('directs a Snap trader with an existing primary party to the existing-party flow', async () => {
    connectExistingUser(returningUser);
    await expect(externalParties.enableUser(trader)).rejects.toMatchObject({
      status: 409,
      message: 'Your Ledger API user already has a primary party. Choose “Use an existing party” to connect it.',
    });
    expect(operatorTransport.post).toHaveBeenCalledOnce();
  });

  it.each([
    [{ code: 'UNAVAILABLE' }, 'UNAVAILABLE'],
    [{ grpcCodeValue: 7, code: 'arbitrary-participant-text' }, 'PERMISSION_DENIED'],
    [{ code: 'arbitrary-participant-text' }, 'UNKNOWN'],
  ] as const)('logs only the gRPC status of a Gateway provisioning failure (%j)', async (fields, grpcStatus) => {
    const failure = cantonError({ ...fields, cause: trader.accessToken });
    connect({}, { 'POST /v2/users': () => Promise.reject(failure) });
    const db = createDatabase({}, () => {});
    vi.spyOn(onboardingStore, 'requirePartyCreationApproval').mockResolvedValue(undefined);
    const log = { warn: vi.fn() };
    try {
      await expect(ensureWalletUser({ db, parties: externalParties, log }, trader)).rejects.toMatchObject({
        status: 503,
        message: 'The venue could not enable your wallet user on Canton. Try again.',
      });
      expect(log.warn).toHaveBeenCalledExactlyOnceWith(
        { accountId: trader.account.id, grpcStatus },
        'Could not provision the wallet user',
      );
      await expect(externalParties.enableUser(trader)).rejects.toBe(failure);
    } finally {
      await db.destroy();
    }
  });

  it('rejects a request to grant rights while preserving a wallet primary party before contacting the participant', async () => {
    const { api, transport } = fakeLedger({});
    // @ts-expect-error This also covers untyped callers of the provisioner.
    const result = ensureDexLedgerUser(api, 'wallet-user', { preservePrimaryParty: true, rights: [canActAs('venue')] });
    await expect(result).rejects.toThrow('Preserving a primary party cannot grant user rights');
    expect(transport.post).not.toHaveBeenCalled();
  });

  it('passes any other failure through', async () => {
    const failure = cantonError({ code: 'PERMISSION_DENIED', grpcCodeValue: 7 });
    const { api, transport } = fakeLedger({ 'POST /v2/users': () => Promise.reject(failure) });
    await expect(ensureDexLedgerUser(api, 'trader-subject')).rejects.toBe(failure);
    expect(transport.get).not.toHaveBeenCalled();
  });

  it.each([
    [returningUser, true],
    [{ ...returningUser, id: 'another-user' }, false],
    [{ ...returningUser, identityProviderId: 'another-provider' }, false],
    [{ ...returningUser, isDeactivated: true }, false],
  ] as const)('preserves the party only for the same active wallet user (%j)', async (existing, valid) => {
    connectExistingUser(existing);
    const result = externalParties.enableUser(trader, { preservePrimaryParty: true });
    if (valid) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toMatchObject({ status: 403 });
    expect(operatorTransport.post).toHaveBeenCalledExactlyOnceWith('/v2/users', {
      body: { user: walletIdentity, rights: [] },
    });
    expect(operatorTransport.patch).not.toHaveBeenCalled();
  });

  it('creates the operator user with its party and grants rights only to one that already existed', async () => {
    const rights = [{ kind: { IdentityProviderAdmin: { value: {} } } }, canActAs('operator::1220')];
    const user = { id: 'operator-user', identityProviderId: dexIdentityProviderId, primaryParty: 'operator::1220' };
    const created = fakeLedger({ 'POST /v2/users': { user } });
    await ensureDexLedgerUser(created.api, 'operator-user', { rights, primaryParty: 'operator::1220' });
    expect(created.transport.post).toHaveBeenCalledExactlyOnceWith('/v2/users', { body: { user, rights } });

    const existed = fakeLedger({
      'POST /v2/users': () => Promise.reject(cantonError({ code: 'USER_ALREADY_EXISTS' })),
      'GET /v2/users/{user-id}': { user },
      'POST /v2/users/{user-id}/rights': {},
    });
    await ensureDexLedgerUser(existed.api, 'operator-user', { rights, primaryParty: 'operator::1220' });
    expect(existed.transport.post).toHaveBeenLastCalledWith('/v2/users/{user-id}/rights', {
      path: { 'user-id': 'operator-user' },
      body: { userId: 'operator-user', identityProviderId: dexIdentityProviderId, rights },
    });
    const otherParty = fakeLedger({
      'POST /v2/users': () => Promise.reject(cantonError({ code: 'USER_ALREADY_EXISTS' })),
      'GET /v2/users/{user-id}': { user: { ...user, primaryParty: 'someone::1220' } },
    });
    await expect(
      ensureDexLedgerUser(otherParty.api, 'operator-user', { rights, primaryParty: 'operator::1220' }),
    ).rejects.toThrow('does not match');
  });
});

describe('preparing a party', () => {
  const venue = {
    'GET /v2/state/connected-synchronizers': { connectedSynchronizers: [{ synchronizerId: SYNCHRONIZER }] },
  };

  it.each(['ED25519', 'SECP256K1'] as const)(
    'asks Canton for the topology of a %s key and returns it once verified',
    async (algorithm) => {
      const key = walletKey(algorithm);
      const { topology } = await registration(key, { partyId: `dex_acme::${key.fingerprint}` });
      const forCaller = connect(
        {
          'GET /v2/parties/participant-id': { participantId: topology.participantId },
          'POST /v2/parties/external/generate-topology': {
            partyId: topology.partyId,
            publicKeyFingerprint: key.fingerprint,
            multiHash: topology.multiHash,
            topologyTransactions: topology.topologyTransactions,
          },
        },
        venue,
      );
      const absent = vi.spyOn(partyTopology, 'effectiveParty').mockResolvedValue(undefined);

      expect(await externalParties.prepare(trader, 'dex_acme', key.publicKey)).toEqual(topology);
      expect(forCaller).toHaveBeenCalledWith(expect.any(String), 'trader-token');
      expect(operatorTransport.get).toHaveBeenCalledExactlyOnceWith('/v2/state/connected-synchronizers', {
        query: { party: 'operator::1220' },
      });
      expect(absent).toHaveBeenCalledExactlyOnceWith(topology.partyId, SYNCHRONIZER);
      expect(traderTransport.post).toHaveBeenCalledExactlyOnceWith('/v2/parties/external/generate-topology', {
        body: {
          synchronizer: SYNCHRONIZER,
          partyHint: 'dex_acme',
          publicKey: {
            format: 'CRYPTO_KEY_FORMAT_DER_X509_SUBJECT_PUBLIC_KEY_INFO',
            keyData: key.publicKey,
            keySpec: algorithm === 'ED25519' ? 'SIGNING_KEY_SPEC_EC_CURVE25519' : 'SIGNING_KEY_SPEC_EC_SECP256K1',
          },
        },
      });
    },
  );

  it('propagates a participant ID failure while the operator primary party is pending', async () => {
    const failure = new Error('Participant ID unavailable');
    connect({ 'GET /v2/parties/participant-id': () => Promise.reject(failure) }, venue);
    const primaryParty = vi
      .spyOn(catalogue.operatorLedger, 'primaryParty')
      .mockImplementation(() => setImmediate('operator::1220'));

    await expect(externalParties.prepare(trader, 'dex_acme', walletKey('ED25519').publicKey)).rejects.toBe(failure);
    expect(primaryParty).toHaveBeenCalledOnce();
    expect(operatorTransport.get).not.toHaveBeenCalled();
    await setImmediate();
  });

  it('rejects an unsupported key before any call', async () => {
    connect({});
    await expect(externalParties.prepare(trader, 'dex_acme', 'AAAA')).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_PARTY_KEY',
    });
    expect(traderTransport.get).not.toHaveBeenCalled();
    expect(operatorTransport.get).not.toHaveBeenCalled();
  });

  it.each([[[]], [[{ synchronizerId: SYNCHRONIZER }, { synchronizerId: 'second::1220' }]]])(
    'refuses to guess the synchronizer when the venue is connected to %j',
    async (connectedSynchronizers) => {
      connect(
        { 'GET /v2/parties/participant-id': { participantId: 'venue::1220aa' } },
        { 'GET /v2/state/connected-synchronizers': { connectedSynchronizers } },
      );
      await expect(externalParties.prepare(trader, 'dex_acme', walletKey('SECP256K1').publicKey)).rejects.toThrow(
        'exactly one venue synchronizer',
      );
      expect(traderTransport.post).not.toHaveBeenCalled();
    },
  );

  it('answers a conflict, without generating anything, when the party already exists', async () => {
    const key = walletKey('SECP256K1');
    const { mapping } = await registration(key);
    connect({ 'GET /v2/parties/participant-id': { participantId: 'venue::1220aa' } }, venue);
    vi.spyOn(partyTopology, 'effectiveParty').mockResolvedValue(mapping);
    await expect(externalParties.prepare(trader, 'dex_acme', key.publicKey)).rejects.toMatchObject({
      status: 409,
      code: 'PARTY_ALREADY_EXISTS',
    });
    expect(traderTransport.post).not.toHaveBeenCalled();
  });

  it.each<[string, (key: ReturnType<typeof walletKey>) => object]>([
    ['another fingerprint', () => ({ publicKeyFingerprint: `1220${'0'.repeat(64)}` })],
    ['another party name', (key) => ({ partyId: `dex_other::${key.fingerprint}` })],
    ['another namespace', () => ({ partyId: `dex_acme::1220${'0'.repeat(64)}` })],
  ])('refuses a generated topology with %s', async (_case, change) => {
    const key = walletKey('SECP256K1');
    const { topology } = await registration(key, { partyId: `dex_acme::${key.fingerprint}` });
    const generated = {
      partyId: topology.partyId,
      publicKeyFingerprint: key.fingerprint,
      multiHash: topology.multiHash,
      topologyTransactions: topology.topologyTransactions,
    };
    connect(
      {
        'GET /v2/parties/participant-id': { participantId: topology.participantId },
        'POST /v2/parties/external/generate-topology': { ...generated, ...change(key) },
      },
      venue,
    );
    vi.spyOn(partyTopology, 'effectiveParty').mockResolvedValue(undefined);
    await expect(externalParties.prepare(trader, 'dex_acme', key.publicKey)).rejects.toThrow(
      'Unexpected generated party identity',
    );
  });

  it('refuses a generated topology that registers another host than this participant', async () => {
    const key = walletKey('SECP256K1');
    const { topology } = await registration(key, {
      partyId: `dex_acme::${key.fingerprint}`,
      participantId: 'elsewhere::1220',
    });
    connect(
      {
        'GET /v2/parties/participant-id': { participantId: 'venue::1220aa' },
        'POST /v2/parties/external/generate-topology': {
          partyId: topology.partyId,
          publicKeyFingerprint: key.fingerprint,
          multiHash: topology.multiHash,
          topologyTransactions: topology.topologyTransactions,
        },
      },
      venue,
    );
    vi.spyOn(partyTopology, 'effectiveParty').mockResolvedValue(undefined);
    await expect(externalParties.prepare(trader, 'dex_acme', key.publicKey)).rejects.toMatchObject({
      status: 409,
      code: 'PARTY_TOPOLOGY_CHANGED',
    });
  });
});

describe('allocating a party', () => {
  it.each([
    ['ED25519', 'SIGNATURE_FORMAT_CONCAT', 'SIGNING_ALGORITHM_SPEC_ED25519'],
    ['SECP256K1', 'SIGNATURE_FORMAT_DER', 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256'],
  ] as const)(
    'submits the %s signature as %s for the trader to act as the party',
    async (algorithm, format, signingAlgorithmSpec) => {
      const key = walletKey(algorithm);
      const { topology } = await registration(key);
      const signature = walletSignature(key, topology.multiHash);
      connect({ 'POST /v2/parties/external/allocate': { partyId: topology.partyId } });
      await externalParties.allocate(trader, topology, signature);
      expect(traderTransport.post).toHaveBeenCalledExactlyOnceWith('/v2/parties/external/allocate', {
        body: {
          synchronizer: topology.synchronizerId,
          identityProviderId: dexIdentityProviderId,
          userId: 'trader-subject',
          waitForAllocation: true,
          onboardingTransactions: topology.topologyTransactions.map((transaction) => ({ transaction })),
          multiHashSignatures: [{ format, signature, signedBy: key.fingerprint, signingAlgorithmSpec }],
        },
      });
    },
  );

  it('re-verifies the stored topology and sends nothing if it no longer matches its key', async () => {
    const key = walletKey('SECP256K1');
    const { topology } = await registration(key);
    connect({ 'POST /v2/parties/external/allocate': { partyId: topology.partyId } });
    await expect(
      externalParties.allocate(trader, { ...topology, publicKeyFingerprint: `1220${'0'.repeat(64)}` }, 'AAAA'),
    ).rejects.toThrow('fingerprint differs');
    await expect(externalParties.allocate(trader, { ...topology, multiHash: 'AAAA' }, 'AAAA')).rejects.toThrow(
      'Invalid generated',
    );
    await expect(
      externalParties.allocate(trader, { ...topology, participantId: 'elsewhere::1220' }, 'AAAA'),
    ).rejects.toMatchObject({ status: 409, code: 'PARTY_TOPOLOGY_CHANGED' });
    expect(traderTransport.post).not.toHaveBeenCalled();
  });

  it('fails when Canton allocated another party than the signed one', async () => {
    const { topology } = await registration(walletKey('SECP256K1'));
    connect({ 'POST /v2/parties/external/allocate': { partyId: 'another::1220' } });
    await expect(externalParties.allocate(trader, topology, 'AAAA')).rejects.toThrow('Allocated party differs');
  });

  it.each<[string, object]>([
    ['the already-exists code', { code: 'EXTERNAL_PARTY_ALREADY_EXISTS' }],
    [
      'an invalid-argument error that wraps it',
      {
        code: 'INVALID_ARGUMENT',
        grpcCodeValue: 3,
        cause: 'EXTERNAL_PARTY_ALREADY_EXISTS(8,abc12345): The party exists',
      },
    ],
    [
      'an already-exists error naming the party',
      {
        code: 'ALREADY_EXISTS',
        grpcCodeValue: 6,
        cause: 'Party dex_acme::1220ab already exists on synchronizer global-domain::1220bb',
      },
    ],
  ])('treats %s as a lost earlier response, to be confirmed by the caller', async (_case, error) => {
    const { topology } = await registration(walletKey('SECP256K1'));
    connect({ 'POST /v2/parties/external/allocate': () => Promise.reject(cantonError(error)) });
    await expect(externalParties.allocate(trader, topology, 'AAAA')).resolves.toBeUndefined();
  });

  it.each<[string, object, object]>([
    [
      'an invalid argument',
      { code: 'INVALID_ARGUMENT', grpcCodeValue: 3, cause: 'The signature is invalid' },
      { status: 400, code: 'PARTY_ALLOCATION_REJECTED' },
    ],
    [
      'a denied permission',
      { code: 'PERMISSION_DENIED', grpcCodeValue: 7 },
      { status: 403, code: 'PARTY_ALLOCATION_REJECTED' },
    ],
    [
      'an unauthenticated call',
      { code: 'UNAUTHENTICATED', grpcCodeValue: 16 },
      { status: 403, code: 'PARTY_ALLOCATION_REJECTED' },
    ],
  ])('reports %s as a rejected allocation', async (_case, error, expected) => {
    const { topology } = await registration(walletKey('SECP256K1'));
    connect({ 'POST /v2/parties/external/allocate': () => Promise.reject(cantonError(error)) });
    await expect(externalParties.allocate(trader, topology, 'AAAA')).rejects.toMatchObject(expected);
  });

  it.each<[string, unknown]>([
    ['an unavailable participant', cantonError({ code: 'UNAVAILABLE', grpcCodeValue: 14 })],
    ['a network failure', new TypeError('fetch failed')],
    ['a thrown string', 'boom'],
  ])('passes %s through unchanged, leaving the outcome unknown', async (_case, failure) => {
    const { topology } = await registration(walletKey('SECP256K1'));
    connect({
      'POST /v2/parties/external/allocate': () => {
        throw failure;
      },
    });
    await expect(externalParties.allocate(trader, topology, 'AAAA')).rejects.toBe(failure);
  });
});

describe('confirming a registration', () => {
  const unconfirmed = { status: 503, code: 'PARTY_ALLOCATION_UNCONFIRMED' };
  const now = Date.parse('2026-11-26T12:00:00Z');

  async function registered(changes: Routes = {}, options: Parameters<typeof registration>[1] = {}) {
    const key = walletKey('SECP256K1');
    const fixture = await registration(key, options);
    const { topology } = fixture;
    connect({
      'GET /v2/users/{user-id}/rights': { rights: [canActAs(topology.partyId)] },
      'GET /v2/parties/participant-id': { participantId: topology.participantId },
      'GET /v2/parties/{party}': {
        partyDetails: [{ party: topology.partyId, isLocal: true, identityProviderId: dexIdentityProviderId }],
      },
      'GET /v2/state/connected-synchronizers': {
        connectedSynchronizers: [
          { synchronizerId: topology.synchronizerId, permission: 'PARTICIPANT_PERMISSION_CONFIRMATION' },
        ],
      },
      'GET /v2/packages/{package-id}/status': { packageStatus: 'PACKAGE_STATUS_REGISTERED' },
      'POST /v2/package-vetting/list': {
        vettedPackages: [
          {
            participantId: topology.participantId,
            synchronizerId: topology.synchronizerId,
            packages: [{ packageId: DEX_PACKAGE }],
          },
        ],
      },
      ...changes,
    });
    vi.spyOn(partyTopology, 'effectiveParty').mockResolvedValue(fixture.mapping);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    return fixture;
  }
  const vetting = (topology: { participantId: string; synchronizerId: string }, entry: object) => ({
    vettedPackages: [
      {
        participantId: topology.participantId,
        synchronizerId: topology.synchronizerId,
        packages: [{ packageId: DEX_PACKAGE, ...entry }],
      },
    ],
  });

  it('confirms a party that is mapped, usable by the trader, local, hosted with confirmation rights and vetted', async () => {
    const { topology } = await registered();
    expect(await externalParties.isRegistered(trader, topology)).toBe(true);
    expect(traderTransport.get).toHaveBeenCalledWith('/v2/users/{user-id}/rights', {
      path: { 'user-id': 'trader-subject' },
    });
    expect(traderTransport.get).toHaveBeenCalledWith('/v2/state/connected-synchronizers', {
      query: { party: topology.partyId, identityProviderId: dexIdentityProviderId },
    });
    expect(traderTransport.get).toHaveBeenCalledWith('/v2/parties/{party}', {
      path: { party: topology.partyId },
      query: { 'identity-provider-id': dexIdentityProviderId },
    });
    expect(traderTransport.post).toHaveBeenCalledWith('/v2/package-vetting/list', {
      body: {
        packageMetadataFilter: { packageIds: [DEX_PACKAGE] },
        topologyStateFilter: { participantIds: [topology.participantId], synchronizerIds: [topology.synchronizerId] },
      },
    });
  });

  it('reports a party that Canton does not know at all as not registered', async () => {
    const { topology } = await registered({ 'GET /v2/users/{user-id}/rights': { rights: [] } });
    vi.mocked(partyTopology.effectiveParty).mockResolvedValue(undefined);
    expect(await externalParties.isRegistered(trader, topology)).toBe(false);
    expect(traderTransport.post).not.toHaveBeenCalled();
  });

  it('treats a missing rights list like an empty one', async () => {
    const { topology } = await registered({ 'GET /v2/users/{user-id}/rights': {} });
    vi.mocked(partyTopology.effectiveParty).mockResolvedValue(undefined);
    expect(await externalParties.isRegistered(trader, topology)).toBe(false);
  });

  it('waits when only one of the mapping and the right to act is in place', async () => {
    const mapped = await registered({ 'GET /v2/users/{user-id}/rights': { rights: [canActAs('another::1220')] } });
    await expect(externalParties.isRegistered(trader, mapped.topology)).rejects.toMatchObject(unconfirmed);
    const entitled = await registered();
    vi.mocked(partyTopology.effectiveParty).mockResolvedValue(undefined);
    await expect(externalParties.isRegistered(trader, entitled.topology)).rejects.toMatchObject(unconfirmed);
  });

  it.each(['IdentityProviderAdmin', 'ParticipantAdmin'])(
    'refuses a trader whose user holds the %s right',
    async (right) => {
      const { topology } = await registered();
      traderTransport.get.mockImplementation((resource: string) =>
        resource === '/v2/users/{user-id}/rights'
          ? Promise.resolve({ rights: [canActAs(topology.partyId), { kind: { [right]: { value: {} } } }] })
          : Promise.reject(new Error(`Unexpected ${resource}`)),
      );
      await expect(externalParties.isRegistered(trader, topology)).rejects.toMatchObject({ status: 403 });
    },
  );

  it('marks a mapping that changed since it was signed', async () => {
    const { topology } = await registered();
    const other = await registration(walletKey('SECP256K1'), { partyId: topology.partyId });
    vi.mocked(partyTopology.effectiveParty).mockResolvedValue(other.mapping);
    await expect(externalParties.isRegistered(trader, topology)).rejects.toMatchObject({
      status: 409,
      code: 'PARTY_TOPOLOGY_CHANGED',
    });
  });

  it('waits while the host is still onboarding', async () => {
    const host = { participantUid: 'venue::1220aa', permission: 2, onboarding: {} };
    const { topology } = await registered({}, { mapping: { participants: [host] } });
    await expect(externalParties.isRegistered(trader, topology)).rejects.toMatchObject(unconfirmed);
  });

  it.each<[string, (topology: { partyId: string; participantId: string; synchronizerId: string }) => Routes]>([
    [
      'the trader is connected to another participant',
      () => ({ 'GET /v2/parties/participant-id': { participantId: 'elsewhere::1220' } }),
    ],
    ['the party is unknown to the participant', () => ({ 'GET /v2/parties/{party}': { partyDetails: [] } })],
    [
      'the party is not local',
      (t) => ({
        'GET /v2/parties/{party}': {
          partyDetails: [{ party: t.partyId, isLocal: false, identityProviderId: dexIdentityProviderId }],
        },
      }),
    ],
    [
      'the party is in another identity provider',
      (t) => ({
        'GET /v2/parties/{party}': { partyDetails: [{ party: t.partyId, isLocal: true, identityProviderId: '' }] },
      }),
    ],
    [
      'only another party is listed',
      (t) => ({
        'GET /v2/parties/{party}': {
          partyDetails: [{ party: `${t.partyId}x`, isLocal: true, identityProviderId: dexIdentityProviderId }],
        },
      }),
    ],
    ['the party is hosted on no synchronizer', () => ({ 'GET /v2/state/connected-synchronizers': {} })],
    [
      'the host may only observe',
      (t) => ({
        'GET /v2/state/connected-synchronizers': {
          connectedSynchronizers: [
            { synchronizerId: t.synchronizerId, permission: 'PARTICIPANT_PERMISSION_OBSERVATION' },
          ],
        },
      }),
    ],
    [
      'the host confirms on another synchronizer',
      () => ({
        'GET /v2/state/connected-synchronizers': {
          connectedSynchronizers: [
            { synchronizerId: 'other::1220', permission: 'PARTICIPANT_PERMISSION_CONFIRMATION' },
          ],
        },
      }),
    ],
    [
      'the DEX package is not registered',
      () => ({ 'GET /v2/packages/{package-id}/status': { packageStatus: 'PACKAGE_STATUS_UNSPECIFIED' } }),
    ],
    ['nothing is vetted', () => ({ 'POST /v2/package-vetting/list': {} })],
    [
      'another package is vetted',
      (t) => ({
        'POST /v2/package-vetting/list': {
          vettedPackages: [
            {
              participantId: t.participantId,
              synchronizerId: t.synchronizerId,
              packages: [{ packageId: 'other-package' }],
            },
          ],
        },
      }),
    ],
    [
      'the package is vetted on another participant',
      (t) => ({
        'POST /v2/package-vetting/list': {
          vettedPackages: [
            {
              participantId: 'elsewhere::1220',
              synchronizerId: t.synchronizerId,
              packages: [{ packageId: DEX_PACKAGE }],
            },
          ],
        },
      }),
    ],
    [
      'the package is vetted on another synchronizer',
      (t) => ({
        'POST /v2/package-vetting/list': {
          vettedPackages: [
            { participantId: t.participantId, synchronizerId: 'other::1220', packages: [{ packageId: DEX_PACKAGE }] },
          ],
        },
      }),
    ],
    [
      'the vetting starts in the future',
      (t) => ({
        'POST /v2/package-vetting/list': vetting(t, { validFromInclusive: '2026-11-26T12:00:00.000000001Z' }),
      }),
    ],
    [
      'the vetting has ended',
      (t) => ({ 'POST /v2/package-vetting/list': vetting(t, { validUntilExclusive: '2026-11-26T12:00:00Z' }) }),
    ],
  ])('waits while %s', async (_case, change) => {
    const fixture = await registered();
    const routes = change(fixture.topology);
    traderTransport.get.mockImplementation(fakeLedgerOver(traderTransport.get, routes, 'GET'));
    traderTransport.post.mockImplementation(fakeLedgerOver(traderTransport.post, routes, 'POST'));
    await expect(externalParties.isRegistered(trader, fixture.topology)).rejects.toMatchObject(unconfirmed);
  });

  it.each([
    ['starts exactly now', { validFromInclusive: '2026-11-26T12:00:00Z' }],
    [
      'started a nanosecond ago and ends in a nanosecond',
      { validFromInclusive: '2026-11-26T11:59:59.999999999Z', validUntilExclusive: '2026-11-26T12:00:00.000000001Z' },
    ],
    ['has open bounds', {}],
  ])('accepts a vetting that %s', async (_case, bounds) => {
    const fixture = await registered();
    traderTransport.post.mockResolvedValue(vetting(fixture.topology, bounds));
    expect(await externalParties.isRegistered(trader, fixture.topology)).toBe(true);
  });

  it.each(['26/11/2026', '2026-02-30T12:00:00Z'])('rejects the invalid package vetting start %s', async (timestamp) => {
    const fixture = await registered();
    traderTransport.post.mockResolvedValue(vetting(fixture.topology, { validFromInclusive: timestamp }));
    await expect(externalParties.isRegistered(trader, fixture.topology)).rejects.toThrow('Invalid ledger timestamp');
  });
});

/** Answers the listed routes and defers every other call to the mock's previous behaviour. */
function fakeLedgerOver(original: ReturnType<typeof vi.fn>, routes: Routes, method: string) {
  const previous = original.getMockImplementation() as (resource: string, args?: object) => Promise<unknown>;
  return (resource: string, args?: object) => {
    const reply = routes[`${method} ${resource}`];
    return reply === undefined ? previous(resource, args) : Promise.resolve(reply);
  };
}
