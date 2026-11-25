import { WalletError } from './types.js';

export const SNAP_ID = 'npm:@chainsafe/canton-snap';
export const MIN_SNAP_VERSION = '1.0.1';
export const SNAP_VERSION_RANGE = `>=${MIN_SNAP_VERSION}`;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function readHex(value: unknown, expected: RegExp, field: string): Uint8Array<ArrayBuffer> {
  const text = typeof value === 'string' ? value.replace(/^0x/i, '') : '';
  if (!expected.test(text)) throw new WalletError('response', `The Canton Snap returned an invalid ${field}.`);
  return Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));
}

/** The full SHA-256 multihash as displayed in the Canton Snap's signature prompt. */
export function topologyHex(encoded: unknown): string | null {
  if (typeof encoded !== 'string' || encoded.length !== 48) return null;
  let raw: string;
  try { raw = atob(encoded); } catch { return null; }
  if (raw.length !== 34 || raw.charCodeAt(0) !== 0x12 || raw.charCodeAt(1) !== 0x20 || btoa(raw) !== encoded) {
    return null;
  }
  return hex(Uint8Array.from(raw, (char) => char.charCodeAt(0)));
}

/** Canton fingerprints signing keys with SHA-256 and hash purpose 12. */
export async function snapPublicKey(answer: Record<string, unknown>) {
  // Canton Snap exports secp256k1 SubjectPublicKeyInfo with an uncompressed curve point.
  const spki = readHex(answer.spkiDer, /^3056301006072a8648ce3d020106052b8104000a03420004[0-9a-f]{128}$/i, 'public key');
  const input = new Uint8Array(4 + spki.length);
  input[3] = 12;
  input.set(spki, 4);
  const digest = await crypto.subtle.digest('SHA-256', input);
  const fingerprint = `1220${hex(new Uint8Array(digest))}`;
  if (fingerprint !== answer.fingerprint) throw new WalletError('response', 'The wallet fingerprint does not match its public key.');
  return { publicKey: btoa(String.fromCharCode(...spki)), fingerprint };
}

export function snapSignature(answer: Record<string, unknown>) {
  const signature = readHex(answer.derSignature, /^30(?:[0-9a-f]{2}){7,71}$/i, 'signature');
  if (signature[1] !== signature.length - 2 || typeof answer.fingerprint !== 'string' || !/^1220[0-9a-f]{64}$/.test(answer.fingerprint)) {
    throw new WalletError('response', 'The wallet returned an invalid signature or signing fingerprint.');
  }
  return { signature: btoa(String.fromCharCode(...signature)), fingerprint: answer.fingerprint };
}
