import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { HttpError } from '../platform/errors.js';

export type Algorithm = 'ED25519' | 'SECP256K1';

/** Accepts standard base64 with or without padding, rejecting malformed or truncated encodings. */
function bytes(value: string): Buffer | undefined {
  const decoded = Buffer.from(value, 'base64');
  const padded = decoded.toString('base64');
  return decoded.length && (value === padded || value === padded.replace(/=+$/, '')) ? decoded : undefined;
}

function signingKey(encoded: string): { key: KeyObject; algorithm: Algorithm } {
  const invalid = new HttpError(400, 'Expected an Ed25519 or secp256k1 SPKI public key', 'INVALID_PARTY_KEY');
  const der = bytes(encoded);
  if (!der) throw invalid;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    const canonical = createPublicKey({ key: key.export({ format: 'jwk' }), format: 'jwk' })
      .export({ format: 'der', type: 'spki' });
    if (canonical.equals(der)) {
      if (key.asymmetricKeyType === 'ed25519') return { key, algorithm: 'ED25519' };
      if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'secp256k1') {
        return { key, algorithm: 'SECP256K1' };
      }
    }
  } catch {
    throw invalid;
  }
  throw invalid;
}

/** Computes the Canton signing-key fingerprint used in the external party's namespace. */
export function signingIdentity(publicKey: string): { algorithm: Algorithm; fingerprint: string } {
  const { algorithm } = signingKey(publicKey);
  const spki = Buffer.from(publicKey, 'base64');
  // Canton preserves the legacy raw 32-byte encoding when fingerprinting Ed25519.
  // For secp256k1 it hashes SPKI. Both use the four-byte big-endian public-key hash purpose (12).
  const data = algorithm === 'ED25519' ? spki.subarray(-32) : spki;
  const digest = createHash('sha256').update(Buffer.from([0, 0, 0, 12])).update(data).digest('hex');
  return { algorithm, fingerprint: '1220' + digest };
}

/** Verifies the signature over the exact multihash returned by the participant for this wallet key. */
export function verifyTopology(topology: { publicKey: string; multiHash: string }, encoded: string): void {
  const { key, algorithm } = signingKey(topology.publicKey);
  const hash = bytes(topology.multiHash);
  const signature = bytes(encoded);
  const invalid = new HttpError(400, 'Invalid preparation signature', 'INVALID_PREPARATION_SIGNATURE');
  if (!hash || !signature) throw invalid;
  if (algorithm === 'ED25519' && signature.length === 64 && verify(null, hash, key, signature)) return;
  if (algorithm === 'SECP256K1' && signature.length >= 8 && signature.length <= 72 &&
    verify('sha256', hash, { key, dsaEncoding: 'der' }, signature)) return;
  throw invalid;
}
