/**
 * Checks on an external party's topology. The backend runs them on what the participant generated,
 * and the wallet adapter runs them again before signing, because neither side trusts the other's copy.
 */
import {
  CryptoKeyFormat,
  SigningKeySpec,
  SigningKeyUsage,
  SigningPublicKey,
  UntypedVersionedMessage,
  v30_topology as v30,
  v31_topology as v31,
} from '@canton-network/core-ledger-proto';
import { computeMultiHashForTopology, computeSha256CantonHash } from '@canton-network/core-tx-visualizer';
import { fingerprintPublicKey } from '@canton-network/core-types';
import type { PartyTopology } from './api.js';
import { base64ToBytes, bytesToBase64 } from './bytes.js';

export type SigningAlgorithm = 'ED25519' | 'SECP256K1';
export type PartyMapping = v30.PartyToParticipant | v31.PartyToParticipant;
/** The party, its only host and its only signing key (base64 DER SubjectPublicKeyInfo). */
export type RegisteredParty = Pick<PartyTopology, 'partyId' | 'participantId' | 'publicKey'>;

// Canton prefixes every hash input with a four-byte purpose.
const TOPOLOGY_TRANSACTION_SIGNATURE = 11;
const MULTI_TOPOLOGY_TRANSACTION = 55;

/** Canton's fingerprint of a signing key, which is also the namespace of the external party it controls. */
export async function computeSigningKeyFingerprint(spki: Uint8Array, algorithm: SigningAlgorithm): Promise<string> {
  // Canton fingerprints the raw 32-byte Ed25519 key and the whole secp256k1 SubjectPublicKeyInfo.
  return fingerprintPublicKey(bytesToBase64(algorithm === 'ED25519' ? spki.subarray(-32) : spki));
}

/** Forms the party ID using the signing key's fingerprint as its namespace. */
export function formatExternalPartyId(partyHint: string, fingerprint: string): string {
  return `${partyHint}::${fingerprint}`;
}

/** The only protocol signing key, when its signature suffices for the party. */
export function getSingleProtocolSigningKey(mapping: PartyMapping) {
  const signing = mapping.partySigningKeys;
  const key = signing?.keys[0];
  if (
    signing?.threshold === 1 &&
    signing.keys.length === 1 &&
    key?.format === CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO &&
    key.usage.includes(SigningKeyUsage.PROTOCOL)
  )
    return key.publicKey;
}

/** Whether the mapping gives the party exactly one host, with confirmation rights, and exactly this protocol signing key. */
export function isRegistrationOf(mapping: PartyMapping, party: RegisteredParty): boolean {
  const [host] = mapping.participants;
  const key = getSingleProtocolSigningKey(mapping);
  return (
    mapping.party === party.partyId &&
    mapping.threshold === 1 &&
    mapping.participants.length === 1 &&
    host?.participantUid === party.participantId &&
    host.permission === v30.Enums_ParticipantPermission.CONFIRMATION &&
    !!key &&
    bytesToBase64(key) === bytesToBase64(base64ToBytes(party.publicKey))
  );
}

/** Whether this host has completed onboarding in either topology protocol version. */
export function isHostActive(host: PartyMapping['participants'][number] | undefined): boolean {
  return (
    !!host &&
    ('state' in host ? host.state === v31.PartyToParticipant_HostingParticipant_HostingState.ACTIVE : !host.onboarding)
  );
}

/** The topology is well formed but registers a different party, host or key. */
export class TopologyMismatch extends Error {}

/**
 * Verifies the generated topology: one transaction that first registers this party on this host with
 * this key for every usage, and whose bytes the multihash commits to. Throws `TopologyMismatch` for
 * a different party, host or key, and a plain error for anything malformed.
 */
export async function verifyPreparedTopology(
  topology: RegisteredParty & Pick<PartyTopology, 'topologyTransactions' | 'multiHash'>,
  algorithm: SigningAlgorithm,
): Promise<void> {
  const invalid = new Error('Invalid generated external party topology');
  const [encoded] = topology.topologyTransactions;
  if (!encoded || topology.topologyTransactions.length !== 1) throw invalid;
  const rejectUnknownFields = { readUnknownField: 'throw' } as const;
  const bytes = base64ToBytes(encoded);
  const { version, wrapper } = UntypedVersionedMessage.fromBinary(bytes, rejectUnknownFields);
  const schema = version === 30 ? v30 : version === 31 ? v31 : undefined;
  if (!schema || wrapper.oneofKind !== 'data') throw invalid;
  const transaction = schema.TopologyTransaction.fromBinary(wrapper.data, rejectUnknownFields);
  if (
    transaction.serial !== 1 ||
    transaction.operation !== v30.Enums_TopologyChangeOp.ADD_REPLACE ||
    transaction.mapping?.mapping.oneofKind !== 'partyToParticipant'
  )
    throw invalid;
  const mapping = transaction.mapping.mapping.partyToParticipant;
  if (!isRegistrationOf(mapping, topology))
    throw new TopologyMismatch('The topology registers a different party, host or signing key');
  const key = mapping.partySigningKeys?.keys[0];
  const expectedKey = SigningPublicKey.create({
    format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO,
    publicKey: base64ToBytes(topology.publicKey),
    keySpec: algorithm === 'ED25519' ? SigningKeySpec.EC_CURVE25519 : SigningKeySpec.EC_SECP256K1,
    usage: [SigningKeyUsage.NAMESPACE, SigningKeyUsage.PROTOCOL, SigningKeyUsage.PROOF_OF_OWNERSHIP],
  });
  const transactionHash = await computeSha256CantonHash(TOPOLOGY_TRANSACTION_SIGNATURE, bytes);
  const multiHash = await computeSha256CantonHash(
    MULTI_TOPOLOGY_TRANSACTION,
    await computeMultiHashForTopology([transactionHash]),
  );
  if (
    !isHostActive(mapping.participants[0]) ||
    !key ||
    !SigningPublicKey.equals({ ...key, usage: key.usage.toSorted((a, b) => a - b) }, expectedKey) ||
    bytesToBase64(multiHash) !== topology.multiHash
  )
    throw invalid;
}
