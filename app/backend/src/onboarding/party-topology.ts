import type { PartyTopology } from '@canton-dex/shared';
import {
  isRegistrationOf,
  TopologyMismatch,
  type PartyMapping,
  type RegisteredParty,
} from '@canton-dex/shared/topology';
import {
  InvalidSigningKey,
  InvalidTopologySignature,
  partyMappings,
  verifyTopologySignature as verifySignature,
} from '../canton/party-topology.js';
import { topologyReadEndpoint } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';

export function throwTopologyError(error: unknown): never {
  if (error instanceof InvalidSigningKey) throw new HttpError(400, error.message, 'INVALID_PARTY_KEY');
  if (error instanceof InvalidTopologySignature)
    throw new HttpError(400, error.message, 'INVALID_PREPARATION_SIGNATURE');
  if (error instanceof TopologyMismatch) throw new HttpError(409, error.message, 'PARTY_TOPOLOGY_CHANGED');
  throw error;
}

/** Rejects an invalid preparation signature before the application reserves the party. */
export function verifyTopologySignature(
  party: Pick<PartyTopology, 'publicKey' | 'multiHash'>,
  signature: string,
): void {
  try {
    verifySignature(party, signature);
  } catch (error) {
    throwTopologyError(error);
  }
}

/** A changed host, party or key conflicts with the topology this application signed. */
export function verifyEffectiveParty(mapping: PartyMapping, registered: RegisteredParty): void {
  if (!isRegistrationOf(mapping, registered)) {
    throw new HttpError(
      409,
      'The active party signing keys or hosting permissions differ from this registration',
      'PARTY_TOPOLOGY_CHANGED',
    );
  }
}

export async function effectiveParty(partyId: string, synchronizerId: string) {
  const mappings = await partyMappings(topologyReadEndpoint(), partyId, synchronizerId);
  if (mappings.length > 1) throw new Error('The venue returned multiple active party mappings');
  return mappings[0];
}
