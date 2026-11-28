import type { Value as LedgerValue } from '@canton-network/core-ledger-proto';
import { errorCodes } from '@canton-network/core-rpc-errors';
import type { PartyTopology, PreparedWalletTransaction, WalletTransaction } from '@canton-dex/shared';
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

export function isUserRejection(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    cause.code === errorCodes.provider.userRejectedRequest
  );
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

export interface CantonWallet {
  /** Reads the current connection without prompting the user. */
  status(): Promise<'missing' | 'disconnected' | 'connected'>;
  /** Connects the Canton Snap, asking MetaMask to install it if needed. */
  connect(): Promise<void>;
  /** Reports account, network and disconnect events until the returned function is called. */
  subscribe(onChange: () => void): Promise<() => void>;
  publicKey(keyIndex: number): Promise<WalletKey>;
  /** Checks the registration against the approved party name and wallet key, then asks the Snap to sign. */
  signTopology(
    registration: TopologyRegistration,
    key: WalletKey,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  /** Verifies the trader's intended commands before asking their Snap to sign. */
  signTransaction?(
    prepared: PreparedWalletTransaction,
    intent: WalletTransaction,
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
export function multiHashHex(multiHash: string): string | null {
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
  const { signingKeyFingerprint } = await import('@canton-dex/shared/topology');
  const fingerprint = await signingKeyFingerprint(spki, 'SECP256K1');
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

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function matchesInt64(actual: string, intended: unknown) {
  if (typeof intended === 'number' && Number.isSafeInteger(intended)) return actual === String(intended);
  if (typeof intended !== 'string' || !/^-?\d{1,19}$/.test(intended)) return false;
  const n = BigInt(intended);
  return BigInt.asIntN(64, n) === n && String(n) === actual;
}

// Compare decimal coefficients and powers of ten without converting ledger numbers to doubles.
function decimal(value: unknown, wire = false) {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
  )
    return;
  const parts = /^([+-]?)(\d{1,38})(?:\.(\d{0,37}))?(?:e([+-]?\d{1,3}))?$/.exec(String(value));
  if (!parts?.[2] || (!wire && (parts[1] === '+' || parts[3] === '')) || (typeof value === 'string' && parts[4]))
    return;
  const fraction = parts[3] ?? '';
  const digits = (parts[2] + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const coefficient = digits.replace(/0+$/, '');
  const power = Number(parts[4] ?? '0') - fraction.length + digits.length - coefficient.length;
  if (power < -37 || coefficient.length + Math.max(power, 0) > 38) return;
  return (parts[1] === '-' ? '-' : '') + coefficient + 'e' + String(power);
}

function utcMillis(second: string) {
  if (second.length !== 19 || second.startsWith('0000')) return;
  const millis = Date.parse(second + 'Z');
  if (Number.isFinite(millis) && new Date(millis).toISOString() === second + '.000Z') return millis;
}

function matchesTimestamp(actual: string, intended: unknown) {
  if (typeof intended !== 'string') return false;
  const match = /^(.{19})(?:\.(\d+))?Z$/.exec(intended);
  if (!match?.[1]) return false;
  const millis = utcMillis(match[1]);
  const micros = (match[2] ?? '').slice(0, 6).padEnd(6, '0');
  return millis !== undefined && String(BigInt(millis) * 1000n + BigInt(micros)) === actual;
}

/** Match a prepared LF value against the compact Daml JSON supplied with a command. */
export function matchesLedgerValue(value: LedgerValue | undefined, intended: unknown): boolean {
  // A GenMap key can itself contain maps. Bound the total work of matching unordered keys.
  let remainingComparisons = 1_000_000;

  function matchesFields(entries: [string, LedgerValue | undefined][], intended: unknown) {
    if (!isObject(intended)) return false;
    const keys = new Set(Object.keys(intended));
    return (
      keys.size === entries.length && entries.every(([key, value]) => keys.delete(key) && matches(value, intended[key]))
    );
  }

  function matches(value: LedgerValue | undefined, intended: unknown): boolean {
    if (--remainingComparisons < 0) return false;
    const sum = value?.sum;
    switch (sum?.oneofKind) {
      case 'unit':
        return isObject(intended) && Object.keys(intended).length === 0;
      case 'bool':
        return sum.bool === intended;
      case 'party':
        return sum.party === intended;
      case 'text':
        return sum.text === intended;
      case 'contractId':
        return sum.contractId === intended;
      case 'int64':
        return matchesInt64(sum.int64, intended);
      case 'numeric': {
        const expected = decimal(intended);
        return expected !== undefined && decimal(sum.numeric, true) === expected;
      }
      case 'date':
        return typeof intended === 'string' && utcMillis(intended + 'T00:00:00') === sum.date * 86_400_000;
      case 'timestamp':
        return matchesTimestamp(sum.timestamp, intended);
      case 'record': {
        const fields = sum.record.fields;
        if (isArray(intended)) {
          const labels = fields.map(({ label }) => label).filter(Boolean);
          return (
            new Set(labels).size === labels.length &&
            fields.length === intended.length &&
            fields.every(({ value }, i) => matches(value, intended[i]))
          );
        }
        return (
          fields.every(({ label }) => label !== '') &&
          matchesFields(
            fields.map(({ label, value }) => [label, value]),
            intended,
          )
        );
      }
      case 'textMap':
        return matchesFields(
          sum.textMap.entries.map(({ key, value }) => [key, value]),
          intended,
        );
      case 'list':
        return (
          isArray(intended) &&
          intended.length === sum.list.elements.length &&
          sum.list.elements.every((element, i) => matches(element, intended[i]))
        );
      case 'enum':
        return sum.enum.constructor === intended;
      case 'variant':
        return (
          isObject(intended) &&
          Object.keys(intended).length === 2 &&
          Object.hasOwn(intended, 'tag') &&
          Object.hasOwn(intended, 'value') &&
          sum.variant.constructor === intended.tag &&
          matches(sum.variant.value, intended.value)
        );
      case 'optional': {
        const child = sum.optional.value;
        if (!child) return intended === null;
        if (child.sum.oneofKind !== 'optional') return matches(child, intended);
        if (!isArray(intended)) return false;
        return child.sum.optional.value ? intended.length === 1 && matches(child, intended[0]) : intended.length === 0;
      }
      case 'genMap': {
        const entries = sum.genMap.entries;
        if (!isArray(intended) || entries.length !== intended.length) return false;
        const remaining = new Set(entries);
        for (const pair of intended) {
          if (!isArray(pair) || pair.length !== 2) return false;
          const candidates = entries.filter(({ key }) => matches(key, pair[0]));
          const entry = candidates[0];
          if (candidates.length !== 1 || !entry || !remaining.delete(entry) || !matches(entry.value, pair[1]))
            return false;
        }
        return true;
      }
      default:
        return false;
    }
  }
  return matches(value, intended);
}
