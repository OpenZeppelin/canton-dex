import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { signingKeyFingerprint, type PartyMapping, type SigningAlgorithm } from '@canton-dex/shared/topology';
import {
  ListPartyToParticipantRequest,
  TopologyManagerReadServiceClient,
  v30_topology as v30,
} from '@canton-network/core-ledger-proto';
import { credentials } from '@grpc/grpc-js';
import { GrpcTransport } from '@protobuf-ts/grpc-transport';

/** The public key uses an unsupported key type or encoding. */
export class InvalidSigningKey extends Error {}
/** The multihash or signature could not be decoded, or the signature failed verification. */
export class InvalidTopologySignature extends Error {}

/** Decodes nonempty canonical base64, with or without padding. Other inputs return undefined. */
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
  throw new InvalidSigningKey('Expected an Ed25519 or secp256k1 SPKI public key');
}

/** Identifies the wallet key: its algorithm and its Canton fingerprint, which is the external party's namespace. */
export async function signingIdentity(
  spkiBase64: string,
): Promise<{ algorithm: SigningAlgorithm; fingerprint: string }> {
  const { algorithm } = parseSigningKey(spkiBase64);
  return { algorithm, fingerprint: await signingKeyFingerprint(Buffer.from(spkiBase64, 'base64'), algorithm) };
}

/** Forms the party ID using the signing key's fingerprint as its namespace. */
export function externalPartyId(partyHint: string, fingerprint: string): string {
  return `${partyHint}::${fingerprint}`;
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
  if (!valid) throw new InvalidTopologySignature('Invalid preparation signature');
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

/** Reads the effective authorized mappings for this exact party at the given topology endpoint. */
export async function partyMappings(endpoint: string, party: string, synchronizer: string): Promise<PartyMapping[]> {
  const transport = new GrpcTransport({
    host: endpoint,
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
    // Canton treats filterParty as a prefix. Keep only exact matches.
    return response.results.flatMap(({ item }) => {
      const mapping = item.oneofKind === 'v30' ? item.v30 : item.oneofKind === 'v31' ? item.v31 : undefined;
      return mapping?.party === party ? [mapping] : [];
    });
  } finally {
    transport.close();
  }
}
