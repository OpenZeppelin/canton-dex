import { CryptoKeyFormat, SigningKeySpec, SigningKeyUsage, SigningPublicKey, v30_topology, v31_topology } from '@canton-network/core-ledger-proto';
import { computeMultiHashForTopology, computeSha256CantonHash, decodeTopologyTransaction } from '@canton-network/core-tx-visualizer';
import { topologyHex } from './snap.js';
import { WalletError, type TopologyRegistration, type WalletKey } from './types.js';

const keyUsages = [SigningKeyUsage.NAMESPACE, SigningKeyUsage.PROOF_OF_OWNERSHIP, SigningKeyUsage.PROTOCOL];
const topologyTransactionSignature = 11;
const multiTopologyTransaction = 55;

/** Returns the Snap's hexadecimal multihash after checking the complete, single-key hosting transaction. */
export async function verifyRegistration(registration: TopologyRegistration, key: WalletKey): Promise<string> {
  const { partyHint, partyId, participantId, topologyTransactions, multiHash } = registration;
  const [encoded] = topologyTransactions;
  const mismatch = new WalletError('response', 'The topology does not match this party registration.');
  const hashHex = topologyHex(multiHash);
  if (!hashHex) throw new WalletError('response', 'The venue sent an invalid topology hash.');
  if (!encoded || topologyTransactions.length !== 1 || partyId !== `${partyHint}::${key.fingerprint}`) throw mismatch;

  let decoded;
  try {
    decoded = decodeTopologyTransaction(encoded, { readUnknownField: 'throw' }).transaction;
  } catch (cause) {
    throw new WalletError('response', 'The venue sent an unreadable topology transaction.', { cause });
  }
  const entry = decoded.mapping?.mapping;
  if (decoded.operation !== v30_topology.Enums_TopologyChangeOp.ADD_REPLACE || decoded.serial !== 1 ||
    entry?.oneofKind !== 'partyToParticipant') throw mismatch;

  const { party, participants, threshold, partySigningKeys } = entry.partyToParticipant;
  const [host] = participants;
  if (party !== partyId || threshold !== 1 || participants.length !== 1 || !host || host.participantUid !== participantId ||
    host.permission !== v30_topology.Enums_ParticipantPermission.CONFIRMATION) throw mismatch;
  if ('state' in host ? host.state !== v31_topology.PartyToParticipant_HostingParticipant_HostingState.ACTIVE : host.onboarding !== undefined) throw mismatch;

  const signer = partySigningKeys?.keys[0];
  if (partySigningKeys?.threshold !== 1 || partySigningKeys.keys.length !== 1 || !signer ||
    signer.usage.length !== keyUsages.length || !keyUsages.every((usage) => signer.usage.includes(usage))) throw mismatch;
  const expectedKey = SigningPublicKey.create({
    format: CryptoKeyFormat.DER_X509_SUBJECT_PUBLIC_KEY_INFO, keySpec: SigningKeySpec.EC_SECP256K1,
    publicKey: Uint8Array.from(atob(key.publicKey), (char) => char.charCodeAt(0)), usage: signer.usage,
  });
  if (!SigningPublicKey.equals(signer, expectedKey)) throw mismatch;

  const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
  const txHash = await computeSha256CantonHash(topologyTransactionSignature, bytes);
  const group = await computeMultiHashForTopology([txHash]);
  const hash = await computeSha256CantonHash(multiTopologyTransaction, group);
  if (btoa(String.fromCharCode(...hash)) !== multiHash) throw mismatch;
  return hashHex;
}
