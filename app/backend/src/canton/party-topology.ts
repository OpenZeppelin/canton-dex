import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import {
  isRegistrationOf,
  signingKeyFingerprint,
  TopologyMismatch,
  verifyPreparedTopology as verifySharedTopology,
  type PartyMapping,
  type RegisteredParty,
  type SigningAlgorithm,
} from '@canton-dex/shared/topology';
import {
  ListPartyToParticipantRequest,
  TopologyManagerReadServiceClient,
  v30_topology as v30,
} from '@canton-network/core-ledger-proto';
import { credentials } from '@grpc/grpc-js';
import { GrpcTransport } from '@protobuf-ts/grpc-transport';
import { topologyReadEndpoint } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';

/** Decodes standard base64 with or without padding; malformed or truncated text gives undefined. */
function decodeBase64Strict(encoded: string): Buffer | undefined {
  const decoded = Buffer.from(encoded, 'base64');
  const canonical = decoded.toString('base64');
  return decoded.length && (encoded === canonical || encoded === canonical.replace(/=+$/, '')) ? decoded : undefined;
}

/** Accepts only the canonical DER encoding of an Ed25519 or secp256k1 SubjectPublicKeyInfo. */
function parseSigningKey(spkiBase64: string): { key: KeyObject; algorithm: SigningAlgorithm } {
  try {
    const der = decodeBase64Strict(spkiBase64);
    const key = createPublicKey({ key: der ?? '', format: 'der', type: 'spki' });
    const canonical = createPublicKey({ key: key.export({ format: 'jwk' }), format: 'jwk' }).export({
      format: 'der',
      type: 'spki',
    });
    if (der && canonical.equals(der)) {
      if (key.asymmetricKeyType === 'ed25519') return { key, algorithm: 'ED25519' };
      if (key.asymmetricKeyDetails?.namedCurve === 'secp256k1') return { key, algorithm: 'SECP256K1' };
    }
  } catch {
    /* An unreadable key is reported like an unsupported one. */
  }
  throw new HttpError(400, 'Expected an Ed25519 or secp256k1 SPKI public key', 'INVALID_PARTY_KEY');
}

/** Identifies the wallet key: its algorithm and its Canton fingerprint, which is the external party's namespace. */
export async function signingIdentity(
  spkiBase64: string,
): Promise<{ algorithm: SigningAlgorithm; fingerprint: string }> {
  const { algorithm } = parseSigningKey(spkiBase64);
  return { algorithm, fingerprint: await signingKeyFingerprint(Buffer.from(spkiBase64, 'base64'), algorithm) };
}

/** Verifies the wallet's signature over the exact hash that the participant returned for it to sign. */
export function verifyWalletSignature(publicKey: string, hashBase64: string, signatureBase64: string): void {
  const { key, algorithm } = parseSigningKey(publicKey);
  const hash = decodeBase64Strict(hashBase64);
  const signature = decodeBase64Strict(signatureBase64);
  const valid =
    hash &&
    signature &&
    (algorithm === 'ED25519'
      ? signature.length === 64 && verify(null, hash, key, signature)
      : signature.length >= 8 &&
        signature.length <= 72 &&
        verify('sha256', hash, { key, dsaEncoding: 'der' }, signature));
  if (!valid) throw new HttpError(400, 'Invalid preparation signature', 'INVALID_PREPARATION_SIGNATURE');
}

/** A wallet signature as the Ledger API takes it: the raw Ed25519 signature, or DER ECDSA over SHA-256. */
export function ledgerSignature(algorithm: SigningAlgorithm, signature: string, signedBy: string) {
  const isEd25519 = algorithm === 'ED25519';
  return {
    format: isEd25519 ? 'SIGNATURE_FORMAT_CONCAT' : 'SIGNATURE_FORMAT_DER',
    signature,
    signedBy,
    signingAlgorithmSpec: isEd25519 ? 'SIGNING_ALGORITHM_SPEC_ED25519' : 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
  };
}

/** Reads the effective authorized mapping for this exact party through the venue's read-only proxy. */
export async function effectiveParty(party: string, synchronizer: string): Promise<PartyMapping | undefined> {
  const transport = new GrpcTransport({
    host: topologyReadEndpoint(),
    channelCredentials: credentials.createInsecure(),
  });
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
    const { response } = await new TopologyManagerReadServiceClient(transport).listPartyToParticipant(request, {
      timeout: 10_000,
    });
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

/** Rejects an effective mapping that no longer gives the party its venue host and the wallet's key. */
export function verifyEffectiveParty(mapping: PartyMapping, registered: RegisteredParty): void {
  if (!isRegistrationOf(mapping, registered)) {
    throw new HttpError(
      409,
      'The active party signing keys or hosting permissions differ from this registration',
      'PARTY_TOPOLOGY_CHANGED',
    );
  }
}

/** Runs the shared topology check and reports a different party, host or key with the code the workflow branches on. */
export async function verifyPreparedTopology(
  topology: Parameters<typeof verifySharedTopology>[0],
  algorithm: SigningAlgorithm,
): Promise<void> {
  try {
    await verifySharedTopology(topology, algorithm);
  } catch (error) {
    if (error instanceof TopologyMismatch) throw new HttpError(409, error.message, 'PARTY_TOPOLOGY_CHANGED');
    throw error;
  }
}
