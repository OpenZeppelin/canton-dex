import { vi } from 'vitest';
import { createDexClient, type DexClientConfig } from './client.js';
import type { PartyWallet } from './wallets/party-wallet.js';
import type { CantonWallet } from './wallets/wallet.js';

export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: RequestCredentials | undefined;
  redirect: RequestRedirect | undefined;
  signal: AbortSignal | undefined;
}

export function recordFetch(reply: (call: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const body = init?.body;
    if (body != null && typeof body !== 'string') throw new TypeError('Expected a JSON request body');
    const call: RecordedCall = {
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: body ?? undefined,
      credentials: init?.credentials,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetchImpl };
}

export function jsonResponse(status: number, body: unknown, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

export function clientAnswering(reply: Parameters<typeof recordFetch>[0], config: Partial<DexClientConfig> = {}) {
  const { calls, fetchImpl } = recordFetch(reply);
  const client = createDexClient({
    baseUrl: 'https://venue.example.com',
    getAccessToken: () => 'token',
    ...config,
    fetchImpl,
  });
  return { client, calls };
}

export function clientWith(body: unknown, status = 200, contentType = 'application/json') {
  return clientAnswering(() => jsonResponse(status, body, contentType));
}

/** A connected Canton Snap. Its prompts are mocks without an answer: pass the ones the test drives. */
export function fakeCantonWallet<T extends Partial<CantonWallet> = object>(overrides: T = {} as T) {
  const wallet = {
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('connected'),
    connect: vi.fn<CantonWallet['connect']>().mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(() => {}),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signClaim: vi.fn<CantonWallet['signClaim']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
  };
  return Object.assign(wallet, overrides) satisfies CantonWallet;
}

/** A connected CIP-0103 wallet that approves every request. `notify` reports to its subscriber as the wallet would. */
export function fakePartyWallet<T extends Partial<PartyWallet> = object>(overrides: T = {} as T) {
  const notify: { changed: () => void; disconnected: (reason?: string) => void } = {
    changed: () => {},
    disconnected: () => {},
  };
  const wallet = {
    requiresPrimary: true as boolean,
    connect: vi.fn<PartyWallet['connect']>().mockResolvedValue(undefined),
    accounts: vi.fn<PartyWallet['accounts']>().mockResolvedValue([]),
    approvePing: vi.fn<PartyWallet['approvePing']>().mockResolvedValue(undefined),
    approveTransaction: vi.fn<PartyWallet['approveTransaction']>().mockResolvedValue(undefined),
    subscribe: vi.fn<PartyWallet['subscribe']>((changed, disconnected) => {
      notify.changed = changed;
      notify.disconnected = disconnected;
      return () => {};
    }),
    dispose: vi.fn<PartyWallet['dispose']>(),
    notify,
  };
  return Object.assign(wallet, overrides) satisfies PartyWallet;
}
