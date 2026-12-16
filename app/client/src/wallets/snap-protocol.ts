import { base64ToBytes, bytesToBase64, bytesToHex } from '@canton-dex/shared/bytes';
import { WalletError } from './wallet-errors.js';

export const SNAP_ID = 'npm:@chainsafe/canton-snap';
export const MIN_SNAP_VERSION = '1.0.1';
export const MAX_KEY_INDEX = 1000;

export function isKeyIndex(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_KEY_INDEX;
}

/** Base64 DER SubjectPublicKeyInfo and its Canton fingerprint. */
export interface WalletKey {
  publicKey: string;
  fingerprint: string;
}

function parseSnapHex(value: unknown, format: RegExp, label: string): Uint8Array<ArrayBuffer> {
  const digits = typeof value === 'string' ? value.replace(/^0x/i, '') : '';
  if (!format.test(digits)) throw new WalletError('response', `The Canton Snap returned an invalid ${label}.`);
  return Uint8Array.from(digits.match(/../g) ?? [], (byte) => parseInt(byte, 16));
}

/** The 34-byte SHA-256 multihash in hexadecimal, as the Snap's signature prompt displays it; null when malformed. */
export function toMultiHashHex(multiHash: string): string | null {
  if (typeof multiHash !== 'string' || multiHash.length !== 48) return null;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(multiHash);
  } catch {
    return null;
  }
  return bytes.length === 34 && bytes[0] === 0x12 && bytes[1] === 0x20 && bytesToBase64(bytes) === multiHash
    ? bytesToHex(bytes)
    : null;
}

/** Recomputes the fingerprint from the exported key, so a wrong one from the Snap is caught here. */
export async function parseSnapPublicKey(answer: Record<string, unknown>): Promise<WalletKey> {
  // The Snap exports secp256k1 SubjectPublicKeyInfo with an uncompressed curve point.
  const spki = parseSnapHex(
    answer.spkiDer,
    /^3056301006072a8648ce3d020106052b8104000a03420004[0-9a-f]{128}$/i,
    'public key',
  );
  const { computeSigningKeyFingerprint } = await import('@canton-dex/shared/topology');
  const fingerprint = await computeSigningKeyFingerprint(spki, 'SECP256K1');
  if (fingerprint !== answer.fingerprint)
    throw new WalletError('response', 'The wallet fingerprint does not match its public key.');
  return { publicKey: bytesToBase64(spki), fingerprint };
}

/** A Snap signature, base64 DER, and the fingerprint of the key that made it. */
export interface SnapSignature {
  signature: string;
  fingerprint: string;
}

export function parseSnapSignature(answer: Record<string, unknown>): SnapSignature {
  const der = parseSnapHex(answer.derSignature, /^30(?:[0-9a-f]{2}){7,71}$/i, 'signature');
  if (
    der[1] !== der.length - 2 ||
    typeof answer.fingerprint !== 'string' ||
    !/^1220[0-9a-f]{64}$/.test(answer.fingerprint)
  ) {
    throw new WalletError('response', 'The wallet returned an invalid signature or signing fingerprint.');
  }
  return { signature: bytesToBase64(der), fingerprint: answer.fingerprint };
}
