import {
  CryptoKeyFormat, ListPartyToParticipantRequest, SigningKeySpec, SigningKeyUsage, SigningPublicKey,
  TopologyManagerReadServiceClient, UntypedVersionedMessage, v30_topology as v30, v31_topology as v31,
} from '@canton-network/core-ledger-proto';
import { SDK } from '@canton-network/wallet-sdk';
import { credentials } from '@grpc/grpc-js';
import { GrpcTransport } from '@protobuf-ts/grpc-transport';
import { topologyReadEndpoint } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import type { PartyTopology } from './external-parties.js';
import type { Algorithm } from '../onboarding/signatures.js';

type PartyMapping = v30.PartyToParticipant | v31.PartyToParticipant;

/** Reads the effective authorized mapping for this exact party through the venue's read-only proxy. */
export async function effectiveParty(party: string, synchronizer: string): Promise<PartyMapping | undefined> {
  const transport = new GrpcTransport({ host: topologyReadEndpoint(), channelCredentials: credentials.createInsecure() });
  try {
    const now = Date.now();
    const snapshot = { seconds: BigInt(Math.floor(now / 1000)), nanos: (now % 1000) * 1_000_000 };
    const request = ListPartyToParticipantRequest.create({
      baseQuery: {
        store: { store: { oneofKind: 'synchronizer', synchronizer: { kind: { oneofKind: 'id', id: synchronizer } } } },
        operation: v30.Enums_TopologyChangeOp.ADD_REPLACE,
        timeQuery: { oneofKind: 'snapshot', snapshot },
      },
      filterParty: party,
    });
    const { response } = await new TopologyManagerReadServiceClient(transport).listPartyToParticipant(request, { timeout: 10_000 });
    // Canton treats filterParty as a prefix. A single exact active mapping is authoritative.
    const exact = response.results.flatMap(({ item }) => {
      const mapping = item.oneofKind === 'v30' ? item.v30 : item.oneofKind === 'v31' ? item.v31 : undefined;
      return mapping?.party === party ? [mapping] : [];
    });
    if (exact.length > 1) throw new Error('The venue returned multiple active party mappings');
    return exact[0];
  } finally {
    transport.close();
  }
}

/** Compares the effective protocol signing keys and participant threshold with the venue-hosted preparation. */
export function verifyEffectiveParty(mapping: PartyMapping, prepared: Pick<PartyTopology, 'partyId' | 'participantId' | 'publicKey'>): void {
  const signing = mapping.partySigningKeys;
  const host = mapping.participants[0];
  const key = signing?.keys[0];
  if (mapping.party !== prepared.partyId || mapping.threshold !== 1 || mapping.participants.length !== 1 ||
    host?.participantUid !== prepared.participantId || host.permission !== v30.Enums_ParticipantPermission.CONFIRMATION ||
    signing?.threshold !== 1 || signing.keys.length !== 1 || key?.format !== CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO ||
    !key.usage.includes(SigningKeyUsage.PROTOCOL) || !Buffer.from(key.publicKey).equals(Buffer.from(prepared.publicKey, 'base64'))) {
    throw new HttpError(409, 'The active party signing keys or hosting permissions differ from this registration', 'PARTY_TOPOLOGY_CHANGED');
  }
}

/** Returns whether the sole host has completed onboarding in its topology protocol version. */
export function isHostActive(mapping: PartyMapping): boolean {
  const host = mapping.participants[0];
  return !!host && ('state' in host ? host.state === v31.PartyToParticipant_HostingParticipant_HostingState.ACTIVE : !host.onboarding);
}

/** Validates the initial hosting grant and the exact bytes committed to by the wallet's multihash. */
export async function verifyPreparedTopology(
  party: Pick<PartyTopology, 'partyId' | 'participantId' | 'publicKey' | 'topologyTransactions' | 'multiHash'>,
  algorithm: Algorithm,
): Promise<void> {
  const invalid = () => new Error('Invalid generated external party topology');
  const [encoded] = party.topologyTransactions;
  if (!encoded || party.topologyTransactions.length !== 1) throw invalid();
  const strict = { readUnknownField: 'throw' } as const;
  const bytes = Buffer.from(encoded, 'base64');
  const { version, wrapper } = UntypedVersionedMessage.fromBinary(bytes, strict);
  const schema = version === 30 ? v30 : version === 31 ? v31 : undefined;
  if (!schema || wrapper.oneofKind !== 'data') throw invalid();
  const tx = schema.TopologyTransaction.fromBinary(wrapper.data, strict);
  if (tx.serial !== 1 || tx.operation !== v30.Enums_TopologyChangeOp.ADD_REPLACE ||
    tx.mapping?.mapping.oneofKind !== 'partyToParticipant') throw invalid();
  const mapping = tx.mapping.mapping.partyToParticipant;
  verifyEffectiveParty(mapping, party);
  const key = mapping.partySigningKeys?.keys[0];
  const expectedKey = SigningPublicKey.create({
    format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO, publicKey: Buffer.from(party.publicKey, 'base64'),
    keySpec: algorithm === 'ED25519' ? SigningKeySpec.EC_CURVE25519 : SigningKeySpec.EC_SECP256K1,
    usage: [SigningKeyUsage.NAMESPACE, SigningKeyUsage.PROTOCOL, SigningKeyUsage.PROOF_OF_OWNERSHIP],
  });
  if (!isHostActive(mapping) || !key || !SigningPublicKey.equals({ ...key, usage: key.usage.toSorted((a, b) => a - b) }, expectedKey) ||
    await SDK.createOffline().utils.hash.topologyTransaction([bytes]) !== party.multiHash) throw invalid();
}
