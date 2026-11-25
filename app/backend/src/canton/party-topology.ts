import {
  CryptoKeyFormat, Enums_ParticipantPermission, Enums_TopologyChangeOp, ListPartyToParticipantRequest,
  SigningKeyUsage, TopologyManagerReadServiceClient, type PartyToParticipant,
} from '@canton-network/core-ledger-proto';
import { credentials } from '@grpc/grpc-js';
import { GrpcTransport } from '@protobuf-ts/grpc-transport';
import { topologyReadEndpoint } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import type { PartyTopology } from './external-parties.js';

/** Reads the effective authorized mapping for this exact party through the venue's read-only proxy. */
export async function effectiveParty(party: string, synchronizer: string): Promise<PartyToParticipant | undefined> {
  const transport = new GrpcTransport({ host: topologyReadEndpoint(), channelCredentials: credentials.createInsecure() });
  try {
    const now = Date.now();
    const snapshot = { seconds: BigInt(Math.floor(now / 1000)), nanos: (now % 1000) * 1_000_000 };
    const request = ListPartyToParticipantRequest.create({
      baseQuery: {
        store: { store: { oneofKind: 'synchronizer', synchronizer: { kind: { oneofKind: 'id', id: synchronizer } } } },
        operation: Enums_TopologyChangeOp.ADD_REPLACE,
        timeQuery: { oneofKind: 'snapshot', snapshot },
      },
      filterParty: party,
    });
    const { response } = await new TopologyManagerReadServiceClient(transport).listPartyToParticipant(request, { timeout: 10_000 });
    // Canton treats filterParty as a prefix. A single exact active mapping is authoritative.
    const exact = response.results.filter(({ item }) => item?.party === party);
    if (exact.length > 1) throw new Error('The venue returned multiple active party mappings');
    return exact[0]?.item;
  } finally {
    transport.close();
  }
}

/** Compares the effective protocol signing keys and participant threshold with the venue-hosted preparation. */
export function verifyEffectiveParty(mapping: PartyToParticipant, prepared: Pick<PartyTopology, 'partyId' | 'participantId' | 'publicKey'>): void {
  const signing = mapping.partySigningKeys;
  const host = mapping.participants[0];
  const key = signing?.keys[0];
  if (mapping.party !== prepared.partyId || mapping.threshold !== 1 || mapping.participants.length !== 1 ||
    host?.participantUid !== prepared.participantId || host.permission !== Enums_ParticipantPermission.CONFIRMATION ||
    signing?.threshold !== 1 || signing.keys.length !== 1 || key?.format !== CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO ||
    !key.usage.includes(SigningKeyUsage.PROTOCOL) || !Buffer.from(key.publicKey).equals(Buffer.from(prepared.publicKey, 'base64'))) {
    throw new HttpError(409, 'The active party signing keys or hosting permissions differ from this registration', 'PARTY_TOPOLOGY_CHANGED');
  }
}
