import { DappClient, ExtensionAdapter, type StatusEvent } from '@canton-network/dapp-sdk';
import type { Candidate, CipConnection, CipSnapshot, Wallet } from './types';

const DISCOVERY_MS = 300;

export async function discoverCipWallets(): Promise<readonly Candidate[]> {
  const announced = new Map<string, ExtensionAdapter>();
  const receive = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (typeof detail !== 'object' || detail === null || !('id' in detail) || !('name' in detail)) return;
    if (typeof detail.id !== 'string' || !detail.id || typeof detail.name !== 'string' || !detail.name) return;
    const id = `browser:ext:${detail.id}`;
    if (announced.has(id)) return;
    announced.set(id, new ExtensionAdapter({
      providerId: id,
      name: detail.name,
      target: 'target' in detail && typeof detail.target === 'string' ? detail.target : detail.id,
    }));
  };
  window.addEventListener('canton:announceProvider', receive);
  try {
    window.dispatchEvent(new CustomEvent('canton:requestProvider', { detail: {} }));
    await new Promise((resolve) => window.setTimeout(resolve, DISCOVERY_MS));
  } finally {
    window.removeEventListener('canton:announceProvider', receive);
  }
  const adapters = announced.size ? [...announced.values()] : [new ExtensionAdapter()];
  const detected = await Promise.all(adapters.map(async (adapter) =>
    await adapter.detect() ? { id: adapter.providerId, name: adapter.name, adapter } : null,
  ));
  return detected.filter((item) => item !== null);
}

function eligible(accounts: Wallet[], networkId: string): Wallet[] {
  if (!Array.isArray(accounts)) throw new Error('The wallet did not return an account list.');
  return accounts.filter((account) => typeof account.partyId === 'string' && account.partyId.trim() &&
    account.networkId === networkId && account.status === 'allocated' && account.disabled !== true,
  );
}

function accountIdentity(accounts: readonly Wallet[]): string {
  return JSON.stringify(accounts.map((account) => [
    account.partyId, account.networkId, account.publicKey, account.namespace, account.signingProviderId, account.primary,
  ]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

export function createCipConnection({ id, name, adapter }: Candidate): CipConnection {
  const client = new DappClient(adapter.provider(), {
    providerType: adapter.type,
    ...(adapter.target ? { target: adapter.target } : {}),
  });
  let current: CipSnapshot | undefined;

  async function snapshot(): Promise<CipSnapshot> {
    const { connection, network } = await client.status();
    if (!connection.isConnected) throw new Error(connection.reason || 'The wallet is not connected.');
    if (!connection.isNetworkConnected) {
      throw new Error(connection.networkReason || 'The wallet is not connected to a network.');
    }
    const networkId = network?.networkId;
    if (typeof networkId !== 'string' || !networkId.trim()) throw new Error('The wallet did not identify its network.');
    const accounts = eligible(await client.listAccounts(), networkId);
    current = { accounts, networkId };
    return current;
  }

  return {
    providerId: id,
    name,
    client,
    async connect() {
      await client.connect();
      return snapshot();
    },
    snapshot,
    subscribe(onChange) {
      const onStatus = (status: Partial<StatusEvent> | null | undefined) => {
        if (status?.connection?.isConnected !== true || !status.connection.isNetworkConnected ||
          status.network?.networkId !== current?.networkId) onChange();
      };
      const onAccounts = (accounts: Wallet[]) => {
        try {
          if (!current || accountIdentity(eligible(accounts, current.networkId)) !== accountIdentity(current.accounts)) {
            onChange();
          }
        } catch {
          onChange();
        }
      };
      client.onStatusChanged(onStatus);
      client.onAccountsChanged(onAccounts);
      return () => {
        client.removeOnStatusChanged(onStatus);
        client.removeOnAccountsChanged(onAccounts);
      };
    },
    async disconnect() {
      current = undefined;
      try {
        await client.disconnect();
      } finally {
        adapter.teardown();
      }
    },
  };
}
