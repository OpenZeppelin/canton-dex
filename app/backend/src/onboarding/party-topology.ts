import type { PartyTopology } from '@canton-dex/shared';
import {
  isRegistrationOf,
  TopologyMismatch,
  type PartyMapping,
  type RegisteredParty,
} from '@canton-dex/shared/topology';
import {
  InvalidSigningKey,
  InvalidWalletSignature,
  listPartyMappings,
  verifyWalletSignature,
} from '../canton/party-topology.js';
import { getTopologyReadEndpoint } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';

/** Maps invalid keys, invalid signatures and changed topology to onboarding HTTP errors. */
export function throwTopologyError(error: unknown): never {
  if (error instanceof InvalidSigningKey)
    throw new HttpError(400, error.message, 'INVALID_PARTY_KEY', { cause: error });
  if (error instanceof InvalidWalletSignature)
    throw new HttpError(400, error.message, 'INVALID_PREPARATION_SIGNATURE', { cause: error });
  if (error instanceof TopologyMismatch)
    throw new HttpError(409, error.message, 'PARTY_TOPOLOGY_CHANGED', { cause: error });
  throw error;
}

/** Rejects an invalid preparation signature before the application reserves the party. */
export function verifyTopologySignature(
  party: Pick<PartyTopology, 'publicKey' | 'multiHash'>,
  signature: string,
): void {
  try {
    verifyWalletSignature(party.publicKey, party.multiHash, signature);
  } catch (error) {
    throwTopologyError(error);
  }
}

/** Checks the active party, host and signing key against the registration signed by the wallet. */
export function verifyEffectiveParty(mapping: PartyMapping, registered: RegisteredParty): void {
  if (!isRegistrationOf(mapping, registered)) {
    throw new HttpError(
      409,
      'The active party signing keys or hosting permissions differ from this registration',
      'PARTY_TOPOLOGY_CHANGED',
    );
  }
}

/** Reads the party's active mapping on the synchronizer. Multiple exact matches are an error. */
export async function loadEffectiveParty(partyId: string, synchronizerId: string) {
  const mappings = await listPartyMappings(getTopologyReadEndpoint(), partyId, synchronizerId);
  if (mappings.length > 1) throw new Error('The venue returned multiple active party mappings');
  return mappings[0];
}
