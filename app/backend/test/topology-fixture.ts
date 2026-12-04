import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { PartyTopology } from '@canton-dex/shared';
import type { SigningAlgorithm } from '@canton-dex/shared/topology';
import {
  CryptoKeyFormat,
  SigningKeySpec,
  SigningKeyUsage,
  UntypedVersionedMessage,
  v30_topology as v30,
  v31_topology as v31,
} from '@canton-network/core-ledger-proto';
import { SDK } from '@canton-network/wallet-sdk';

const offline = SDK.createOffline({ logAdapter: 'console' });

export interface WalletKey {
  readonly algorithm: SigningAlgorithm;
  readonly privateKey: KeyObject;
  readonly spki: Buffer;
  /** Base64 DER SubjectPublicKeyInfo, as the wallet sends it. */
  readonly publicKey: string;
  /** Computed here with Node's hash, independently of the code under test. */
  readonly fingerprint: string;
}

export function createWalletKey(algorithm: SigningAlgorithm): WalletKey {
  const pair =
    algorithm === 'ED25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const fingerprinted = algorithm === 'ED25519' ? spki.subarray(-32) : spki;
  const digest = createHash('sha256')
    .update(Buffer.from([0, 0, 0, 12]))
    .update(fingerprinted)
    .digest('hex');
  return {
    algorithm,
    privateKey: pair.privateKey,
    spki,
    publicKey: spki.toString('base64'),
    fingerprint: `1220${digest}`,
  };
}

/** Signs as the wallet does: raw Ed25519, or DER ECDSA over SHA-256 for secp256k1. */
export function createWalletSignature(key: WalletKey, multiHash: string): string {
  const hash = Buffer.from(multiHash, 'base64');
  return sign(key.algorithm === 'ED25519' ? null : 'sha256', hash, key.privateKey).toString('base64');
}

export const ALL_USAGES = [SigningKeyUsage.NAMESPACE, SigningKeyUsage.PROOF_OF_OWNERSHIP, SigningKeyUsage.PROTOCOL];

export function createSigningKey(key: WalletKey, usage = ALL_USAGES) {
  return {
    format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO,
    publicKey: key.spki,
    keySpec: key.algorithm === 'ED25519' ? SigningKeySpec.EC_CURVE25519 : SigningKeySpec.EC_SECP256K1,
    usage,
  };
}

interface RegistrationOptions {
  readonly version?: 30 | 31;
  readonly partyId?: string;
  readonly participantId?: string;
  /** Replaces fields of the party-to-participant mapping. */
  readonly mapping?: object;
  /** Replaces fields of the topology transaction. */
  readonly transaction?: object;
}

/**
 * Builds what the participant generates for an external party: one transaction that registers the party
 * on one host with the wallet's key, and the multihash the wallet signs. The hash comes from the Wallet SDK,
 * not from the code under test.
 */
export async function createRegistration(key: WalletKey, options: RegistrationOptions = {}) {
  const { version = 30, partyId = `trader::${key.fingerprint}`, participantId = 'venue::1220aa' } = options;
  const schema = version === 30 ? v30 : v31;
  const host = {
    participantUid: participantId,
    permission: v30.Enums_ParticipantPermission.CONFIRMATION,
    ...(version === 31 ? { state: v31.PartyToParticipant_HostingParticipant_HostingState.ACTIVE } : {}),
  };
  const mapping = schema.PartyToParticipant.create({
    party: partyId,
    participants: [host],
    threshold: 1,
    partySigningKeys: { threshold: 1, keys: [createSigningKey(key)] },
    ...options.mapping,
  });
  const transaction = schema.TopologyTransaction.create({
    operation: v30.Enums_TopologyChangeOp.ADD_REPLACE,
    serial: 1,
    mapping: { mapping: { oneofKind: 'partyToParticipant', partyToParticipant: mapping as never } },
    ...options.transaction,
  } as never);
  const bytes = UntypedVersionedMessage.toBinary({
    version,
    wrapper: { oneofKind: 'data', data: schema.TopologyTransaction.toBinary(transaction as never) },
  });
  const topology: PartyTopology = {
    partyId,
    participantId,
    publicKey: key.publicKey,
    publicKeyFingerprint: key.fingerprint,
    topologyTransactions: [Buffer.from(bytes).toString('base64')],
    multiHash: await offline.utils.hash.topologyTransaction([bytes]),
    synchronizerId: 'global-domain::1220bb',
  };
  return { topology, mapping, host };
}
