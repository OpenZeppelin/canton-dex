import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  isHostActive,
  isRegistrationOf,
  computeSigningKeyFingerprint,
  TopologyMismatch,
  verifyPreparedTopology,
} from '@canton-dex/shared/topology';
import {
  ListPartyToParticipantRequest,
  SigningKeyUsage,
  TopologyManagerReadServiceClient,
  v30_topology as v30,
  v31_topology as v31,
} from '@canton-network/core-ledger-proto';
import { describe, expect, it, vi } from 'vitest';
import {
  InvalidSigningKey,
  InvalidWalletSignature,
  listPartyMappings,
  computeSigningIdentity,
  verifyWalletSignature,
} from '../../../src/canton/party-topology.js';
import {
  ALL_USAGES,
  createRegistration,
  createSigningKey,
  createWalletKey,
  createWalletSignature,
} from '../../topology-fixture.js';

const ALGORITHMS = ['ED25519', 'SECP256K1'] as const;

const fixedKey = createWalletKey('SECP256K1');

function createConfirmingHost(participantUid: string) {
  return { participantUid, permission: v30.Enums_ParticipantPermission.CONFIRMATION };
}

function toSpki(publicKey: import('node:crypto').KeyObject | Buffer, compress = false): string {
  if (Buffer.isBuffer(publicKey)) {
    // Re-encode the uncompressed point (0x04 || X || Y) as a compressed one (0x02/0x03 || X).
    const point = publicKey.subarray(-65);
    const compressed = Buffer.concat([Buffer.from([(point.at(-1) ?? 0) % 2 ? 0x03 : 0x02]), point.subarray(1, 33)]);
    const algorithm = Buffer.from('301006072a8648ce3d020106052b8104000a', 'hex');
    const bitString = Buffer.concat([Buffer.from([0x03, compressed.length + 1, 0x00]), compressed]);
    const body = Buffer.concat([algorithm, bitString]);
    return compress
      ? Buffer.concat([Buffer.from([0x30, body.length]), body]).toString('base64')
      : publicKey.toString('base64');
  }
  return publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
}

it('sends the exact party filter, synchronizer store and snapshot in the gRPC topology request', async () => {
  const unavailable = new Error('Participant unavailable');
  const snapshot = '2026-11-26T11:30:00.456Z';
  const listPartyToParticipant = vi
    .spyOn(TopologyManagerReadServiceClient.prototype, 'listPartyToParticipant')
    .mockImplementation((request) => {
      expect(ListPartyToParticipantRequest.toJson(request)).toEqual({
        filterParty: 'trader::123',
        baseQuery: {
          store: { synchronizer: { id: 'sync::456' } },
          operation: 'TOPOLOGY_CHANGE_OP_ADD_REPLACE',
          snapshot,
        },
      });
      throw unavailable;
    });
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(snapshot) });
  try {
    await expect(listPartyMappings('localhost:1', 'trader::123', 'sync::456')).rejects.toBe(unavailable);
  } finally {
    listPartyToParticipant.mockRestore();
    vi.useRealTimers();
  }
});

describe('wallet key identity', () => {
  it.each(ALGORITHMS)('recognizes a %s key and computes its Canton fingerprint', async (algorithm) => {
    const key = createWalletKey(algorithm);
    expect(await computeSigningIdentity(key.publicKey)).toEqual({ algorithm, fingerprint: key.fingerprint });
    expect(await computeSigningIdentity(key.publicKey.replace(/=+$/, ''))).toEqual({
      algorithm,
      fingerprint: key.fingerprint,
    });
    expect(await computeSigningKeyFingerprint(key.spki, algorithm)).toBe(key.fingerprint);
  });

  it('gives different keys different fingerprints', async () => {
    const fingerprints = await Promise.all(
      Array.from({ length: 4 }, () => computeSigningIdentity(createWalletKey('SECP256K1').publicKey)),
    );
    expect(new Set(fingerprints.map(({ fingerprint }) => fingerprint)).size).toBe(4);
  });

  it.each<[string, () => string]>([
    ['empty text', () => ''],
    ['text that is not base64', () => 'not base64!'],
    ['random bytes', () => randomBytes(44).toString('base64')],
    ['an RSA key', () => toSpki(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey)],
    ['a P-256 key', () => toSpki(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey)],
    ['an X25519 key', () => toSpki(generateKeyPairSync('x25519').publicKey)],
    [
      'a key followed by extra bytes',
      () => Buffer.concat([createWalletKey('SECP256K1').spki, Buffer.from([0])]).toString('base64'),
    ],
    ['a truncated key', () => createWalletKey('ED25519').spki.subarray(0, 40).toString('base64')],
    ['a key with surrounding whitespace', () => ` ${createWalletKey('ED25519').publicKey} `],
    [
      'a compressed secp256k1 point',
      () =>
        toSpki(
          generateKeyPairSync('ec', {
            namedCurve: 'secp256k1',
            publicKeyEncoding: { type: 'spki', format: 'der' },
            privateKeyEncoding: { type: 'pkcs8', format: 'der' },
          }).publicKey,
          true,
        ),
    ],
  ])('rejects %s as a wallet key', async (_case, publicKey) => {
    await expect(computeSigningIdentity(publicKey())).rejects.toBeInstanceOf(InvalidSigningKey);
  });
});

describe('wallet signature over the multihash', () => {
  it.each(ALGORITHMS)('accepts the %s signature the wallet produces, padded or not', async (algorithm) => {
    const key = createWalletKey(algorithm);
    const { topology } = await createRegistration(key);
    const signature = createWalletSignature(key, topology.multiHash);
    expect(() => {
      verifyWalletSignature(topology.publicKey, topology.multiHash, signature);
      verifyWalletSignature(topology.publicKey, topology.multiHash, signature.replace(/=+$/, ''));
    }).not.toThrow();
  });

  it.each(ALGORITHMS)('rejects a %s signature that is wrong, malformed or made by another key', async (algorithm) => {
    const key = createWalletKey(algorithm);
    const { topology } = await createRegistration(key);
    const signature = Buffer.from(createWalletSignature(key, topology.multiHash), 'base64');
    const flipped = Buffer.from(signature);
    flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
    const candidates = [
      '',
      'not base64!',
      flipped.toString('base64'),
      signature.subarray(0, -1).toString('base64'),
      Buffer.concat([signature, Buffer.from([0])]).toString('base64'),
      randomBytes(64).toString('base64'),
      randomBytes(100).toString('base64'),
      createWalletSignature(createWalletKey(algorithm), topology.multiHash),
      createWalletSignature(key, randomBytes(34).toString('base64')),
    ];
    for (const candidate of candidates) {
      expect(() => {
        verifyWalletSignature(topology.publicKey, topology.multiHash, candidate);
      }, candidate).toThrow(InvalidWalletSignature);
    }
  });

  it('rejects a signature made with the other algorithm', async () => {
    const [ed25519, secp256k1] = [createWalletKey('ED25519'), createWalletKey('SECP256K1')];
    const { topology } = await createRegistration(ed25519);
    expect(() => {
      verifyWalletSignature(
        topology.publicKey,
        topology.multiHash,
        createWalletSignature(secp256k1, topology.multiHash),
      );
    }).toThrow(InvalidWalletSignature);
  });

  it('rejects everything when the stored multihash or key is unreadable', async () => {
    const key = createWalletKey('SECP256K1');
    const { topology } = await createRegistration(key);
    const signature = createWalletSignature(key, topology.multiHash);
    expect(() => {
      verifyWalletSignature(topology.publicKey, '', signature);
    }).toThrow(InvalidWalletSignature);
    expect(() => {
      verifyWalletSignature('AAAA', topology.multiHash, signature);
    }).toThrow(InvalidSigningKey);
  });
});

describe('prepared topology', () => {
  it.each([
    ['ED25519', 30],
    ['ED25519', 31],
    ['SECP256K1', 30],
    ['SECP256K1', 31],
  ] as const)(
    'accepts what the participant generates for a %s key in protocol version %i',
    async (algorithm, version) => {
      const { topology, mapping } = await createRegistration(createWalletKey(algorithm), { version });
      await expect(verifyPreparedTopology(topology, algorithm)).resolves.toBeUndefined();
      expect(isRegistrationOf(mapping, topology)).toBe(true);
      expect(isHostActive(mapping.participants[0])).toBe(true);
    },
  );

  it('reports a topology mismatch for a different party, host or key', async () => {
    const key = createWalletKey('SECP256K1');
    const { topology } = await createRegistration(key);
    for (const expected of [
      { partyId: 'someone-else::1220' },
      { participantId: 'another-venue::1220' },
      { publicKey: createWalletKey('SECP256K1').publicKey },
    ]) {
      await expect(verifyPreparedTopology({ ...topology, ...expected }, 'SECP256K1')).rejects.toBeInstanceOf(
        TopologyMismatch,
      );
    }
  });

  it.each<[string, object]>([
    ['a second host', { participants: [createConfirmingHost('venue::1220aa'), createConfirmingHost('other::1220cc')] }],
    ['no host', { participants: [] }],
    [
      'a host that only observes',
      {
        participants: [
          { ...createConfirmingHost('venue::1220aa'), permission: v30.Enums_ParticipantPermission.OBSERVATION },
        ],
      },
    ],
    [
      'a host that only submits',
      {
        participants: [
          { ...createConfirmingHost('venue::1220aa'), permission: v30.Enums_ParticipantPermission.SUBMISSION },
        ],
      },
    ],
    ['a confirmation threshold of two', { threshold: 2 }],
    ['no signing keys', { partySigningKeys: undefined }],
    ['a signing threshold of two', { partySigningKeys: { threshold: 2, keys: [createSigningKey(fixedKey)] } }],
    [
      'a second signing key',
      {
        partySigningKeys: {
          threshold: 1,
          keys: [createSigningKey(fixedKey), createSigningKey(createWalletKey('SECP256K1'))],
        },
      },
    ],
    [
      'a key that cannot sign protocol messages',
      { partySigningKeys: { threshold: 1, keys: [createSigningKey(fixedKey, [SigningKeyUsage.NAMESPACE])] } },
    ],
  ])('rejects a mapping with %s, prepared or effective', async (_case, mapping) => {
    const { topology, mapping: changed } = await createRegistration(fixedKey, { mapping });
    expect(isRegistrationOf(changed, topology)).toBe(false);
    await expect(verifyPreparedTopology(topology, 'SECP256K1')).rejects.toBeInstanceOf(TopologyMismatch);
  });

  it.each<[string, object]>([
    [
      'a key limited to protocol signing',
      {
        mapping: { partySigningKeys: { threshold: 1, keys: [createSigningKey(fixedKey, [SigningKeyUsage.PROTOCOL])] } },
      },
    ],
    [
      'a key with a usage the wallet did not ask for',
      {
        mapping: {
          partySigningKeys: {
            threshold: 1,
            keys: [createSigningKey(fixedKey, [...ALL_USAGES, SigningKeyUsage.SEQUENCER_AUTHENTICATION])],
          },
        },
      },
    ],
    [
      'a host that is still onboarding',
      { mapping: { participants: [{ ...createConfirmingHost('venue::1220aa'), onboarding: {} }] } },
    ],
    ['a later serial', { transaction: { serial: 2 } }],
    ['a removal', { transaction: { operation: v30.Enums_TopologyChangeOp.REMOVE } }],
    [
      'another kind of mapping',
      {
        transaction: {
          mapping: {
            mapping: {
              oneofKind: 'partyHostingLimits',
              partyHostingLimits: { synchronizerId: 'sync', party: 'trader' },
            },
          },
        },
      },
    ],
    ['no mapping', { transaction: { mapping: undefined } }],
  ])('rejects a prepared transaction with %s', async (_case, options) => {
    const { topology } = await createRegistration(fixedKey, options);
    await expect(verifyPreparedTopology(topology, 'SECP256K1')).rejects.toThrow(
      'Invalid generated external party topology',
    );
  });

  it('rejects a version 31 host that is not active', async () => {
    const hosts = [
      v31.PartyToParticipant_HostingParticipant_HostingState.ONBOARDING,
      v31.PartyToParticipant_HostingParticipant_HostingState.UNSPECIFIED,
    ];
    for (const state of hosts) {
      const { topology, mapping } = await createRegistration(fixedKey, {
        version: 31,
        mapping: { participants: [{ ...createConfirmingHost('venue::1220aa'), state }] },
      });
      expect(isHostActive(mapping.participants[0])).toBe(false);
      await expect(verifyPreparedTopology(topology, 'SECP256K1')).rejects.toThrow('Invalid generated');
    }
  });

  it('rejects a key registered for the other algorithm', async () => {
    const { topology } = await createRegistration(createWalletKey('ED25519'));
    await expect(verifyPreparedTopology(topology, 'SECP256K1')).rejects.toThrow('Invalid generated');
  });

  it('rejects transactions or hashes that do not belong together', async () => {
    const { topology } = await createRegistration(fixedKey);
    const [encoded = ''] = topology.topologyTransactions;
    const tampered = Buffer.from(encoded, 'base64');
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;
    for (const changes of [
      { topologyTransactions: [] },
      { topologyTransactions: [encoded, encoded] },
      { topologyTransactions: [''] },
      { topologyTransactions: ['AAAA'] },
      {
        topologyTransactions: [
          Buffer.concat([Buffer.from(encoded, 'base64'), Buffer.from([0x78, 0x01])]).toString('base64'),
        ],
      },
      { multiHash: '' },
      { multiHash: randomBytes(34).toString('base64') },
      { multiHash: Buffer.from(topology.multiHash, 'base64').subarray(2).toString('base64') },
    ]) {
      await expect(
        verifyPreparedTopology({ ...topology, ...changes }, 'SECP256K1'),
        JSON.stringify(changes),
      ).rejects.toThrow();
    }
    await expect(
      verifyPreparedTopology({ ...topology, topologyTransactions: [tampered.toString('base64')] }, 'SECP256K1'),
    ).rejects.toThrow();
  });
});
