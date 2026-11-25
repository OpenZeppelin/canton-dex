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

export interface WalletKey {
  readonly publicKey: string;
  readonly fingerprint: string;
}

export interface TopologyRegistration {
  readonly partyHint: string;
  readonly partyId: string;
  readonly participantId: string;
  readonly topologyTransactions: readonly string[];
  readonly multiHash: string;
}

export interface CantonWallet {
  /** Reads the current connection without prompting the user. */
  status(): Promise<WalletConnectionStatus>;
  /** Connects the Canton Snap, asking MetaMask to install it if needed. */
  connect(): Promise<void>;
  /** Reports account, network and disconnect events until the returned function is called. */
  subscribe(onChange: () => void): Promise<() => void>;
  /** Asks the wallet for the selected key's base64-encoded SPKI and Canton fingerprint. */
  publicKey(keyIndex: number): Promise<WalletKey>;
  /** Checks the registration against the approved party name and wallet key, then asks the Snap to sign. */
  signTopology(registration: TopologyRegistration, key: WalletKey, keyIndex: number): Promise<{ signature: string; fingerprint: string }>;
}
