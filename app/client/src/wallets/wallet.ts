import { errorCodes } from '@canton-network/core-rpc-errors';
import type { FaucetPreparation, PartyTopology } from '@canton-dex/shared';
import { base64ToBytes, bytesToBase64, bytesToHex } from '@canton-dex/shared/bytes';

export type WalletErrorKind = 'missing' | 'rejected' | 'snap' | 'response';

/** A missing wallet, a dismissed prompt, or a failed Snap request or response. */
export class WalletError extends Error {
  constructor(
    readonly kind: WalletErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'WalletError';
  }
}

function getRpcErrorCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

export function isUserRejection(cause: unknown): boolean {
  return getRpcErrorCode(cause) === errorCodes.provider.userRejectedRequest;
}

/** The wallet no longer accepts the session's credentials. The SDK reports HTTP 401 and 403 this way. */
export function isUnauthorized(cause: unknown): boolean {
  return getRpcErrorCode(cause) === errorCodes.provider.unauthorized;
}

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

/** The prepared topology and the party name the operator approved for it. */
export interface TopologyRegistration
  extends Pick<PartyTopology, 'partyId' | 'participantId' | 'topologyTransactions' | 'multiHash'> {
  partyHint: string;
}

export interface SnapWallet {
  /** Reads the current connection without prompting the user. */
  loadStatus(): Promise<'missing' | 'disconnected' | 'connected'>;
  /** Connects the Canton Snap, asking MetaMask to install it if needed. */
  connect(): Promise<void>;
  /** Reports account, network and disconnect events until the returned function is called. */
  subscribe(onChange: () => void): Promise<() => void>;
  loadPublicKey(keyIndex: number): Promise<WalletKey>;
  /** Checks that the prepared transaction is this party's claim and that the hash is its own, then asks the Snap to sign. */
  signClaim(
    preparation: FaucetPreparation,
    partyId: string,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  /** Checks the registration against the approved party name and wallet key, then asks the Snap to sign. */
  signTopology(
    registration: TopologyRegistration,
    key: WalletKey,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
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

export function parseSnapSignature(answer: Record<string, unknown>): { signature: string; fingerprint: string } {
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
