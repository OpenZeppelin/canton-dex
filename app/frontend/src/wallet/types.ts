import type { DappClient, ExtensionAdapter, Wallet } from '@canton-network/dapp-sdk';

export type { Wallet };

export type WalletErrorKind = 'missing' | 'rejected' | 'snap' | 'response';

export class WalletError extends Error {
  constructor(readonly kind: WalletErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WalletError';
  }
}

export type WalletConnectionStatus = 'missing' | 'disconnected' | 'connected';

export const MAX_KEY_INDEX = 1000;
export function isKeyIndex(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_KEY_INDEX;
}

export interface CantonWallet {
  status(): Promise<WalletConnectionStatus>;
  connect(): Promise<void>;
  subscribe(onChange: () => void): Promise<() => void>;
  /** Asks the wallet for the selected key's base64-encoded SPKI and Canton fingerprint. */
  publicKey(keyIndex: number): Promise<{ publicKey: string; fingerprint: string }>;
  /** Signs the venue's topology multihash and returns the DER signature in base64. */
  signTopology(multiHashBase64: string, keyIndex: number): Promise<{ signature: string; fingerprint: string }>;
}

export interface Candidate {
  readonly id: string;
  readonly name: string;
  readonly adapter: ExtensionAdapter;
}

export interface CipSnapshot {
  readonly accounts: readonly Wallet[];
  readonly networkId: string;
}

export interface CipConnection {
  readonly providerId: string;
  readonly name: string;
  readonly client: DappClient;
  connect(): Promise<CipSnapshot>;
  snapshot(): Promise<CipSnapshot>;
  subscribe(onChange: () => void): () => void;
  disconnect(): Promise<void>;
}
