export type WalletErrorKind = 'missing' | 'rejected' | 'snap' | 'response';

/** Identifies a missing wallet, a dismissed prompt, or a failed Snap request or response. */
export class WalletError extends Error {
  constructor(readonly kind: WalletErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WalletError';
  }
}

export type WalletConnectionStatus = 'missing' | 'disconnected' | 'connected';

export const MAX_KEY_INDEX = 1000;
/** Returns whether this index selects a key supported by the Canton Snap. */
export function isKeyIndex(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_KEY_INDEX;
}

export interface CantonWallet {
  /** Reads the current connection without prompting the user. */
  status(): Promise<WalletConnectionStatus>;
  /** Connects the Canton Snap, asking MetaMask to install it if needed. */
  connect(): Promise<void>;
  /** Reports account, network and disconnect events until the returned function is called. */
  subscribe(onChange: () => void): Promise<() => void>;
  /** Asks the wallet for the selected key's base64-encoded SPKI and Canton fingerprint. */
  publicKey(keyIndex: number): Promise<{ publicKey: string; fingerprint: string }>;
  /** Signs the venue's topology multihash and returns the DER signature in base64. */
  signTopology(multiHashBase64: string, keyIndex: number): Promise<{ signature: string; fingerprint: string }>;
}
