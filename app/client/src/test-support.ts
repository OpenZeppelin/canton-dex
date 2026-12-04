import type { PartyChallenge } from '@canton-dex/shared';
import { vi } from 'vitest';
import { createDexClient, type DexClientConfig } from './client.js';
import type { Cip103Wallet } from './wallets/cip103-wallet.js';
import type { SnapWallet } from './wallets/snap-wallet.js';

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

export function createJsonResponse(status: number, body: unknown, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

export function createClientAnswering(reply: Parameters<typeof recordFetch>[0], config: Partial<DexClientConfig> = {}) {
  const { calls, fetchImpl } = recordFetch(reply);
  const client = createDexClient({
    baseUrl: 'https://venue.example.com',
    loadAccessToken: () => 'token',
    ...config,
    fetchImpl,
  });
  return { client, calls };
}

export function createClientWith(body: unknown, status = 200, contentType = 'application/json') {
  return createClientAnswering(() => createJsonResponse(status, body, contentType));
}

/** A connected Canton Snap. Its prompts are mocks without an answer: pass the ones the test drives. */
export function createFakeSnapWallet<T extends Partial<SnapWallet> = object>(overrides: T = {} as T) {
  const wallet = {
    loadStatus: vi.fn<SnapWallet['loadStatus']>().mockResolvedValue('connected'),
    connect: vi.fn<SnapWallet['connect']>().mockResolvedValue(undefined),
    subscribe: vi.fn<SnapWallet['subscribe']>().mockResolvedValue(() => {}),
    loadPublicKey: vi.fn<SnapWallet['loadPublicKey']>(),
    signClaim: vi.fn<SnapWallet['signClaim']>(),
    signTopology: vi.fn<SnapWallet['signTopology']>(),
  };
  return Object.assign(wallet, overrides) satisfies SnapWallet;
}

/** A connected CIP-0103 wallet that approves every request. `notify` reports to its subscriber as the wallet would. */
export function createFakeCip103Wallet<T extends Partial<Cip103Wallet> = object>(overrides: T = {} as T) {
  const notify: { changed: () => void; disconnected: (reason?: string) => void } = {
    changed: () => {},
    disconnected: () => {},
  };
  const wallet = {
    requiresPrimary: true as boolean,
    connect: vi.fn<Cip103Wallet['connect']>().mockResolvedValue(undefined),
    listAccounts: vi.fn<Cip103Wallet['listAccounts']>().mockResolvedValue([]),
    approvePing: vi.fn<Cip103Wallet['approvePing']>().mockResolvedValue(undefined),
    approveTransaction: vi.fn<Cip103Wallet['approveTransaction']>().mockResolvedValue(undefined),
    subscribe: vi.fn<Cip103Wallet['subscribe']>((changed, disconnected) => {
      notify.changed = changed;
      notify.disconnected = disconnected;
      return () => {};
    }),
    dispose: vi.fn<Cip103Wallet['dispose']>(),
    notify,
  };
  return Object.assign(wallet, overrides) satisfies Cip103Wallet;
}

export function createPing(preparationId: string): PartyChallenge {
  return {
    preparationId,
    partyId: 'Alice::first',
    operator: 'Venue::operator',
    synchronizerId: 'test::sync',
    templateId: 'package:Canton.Internal.Ping:Ping',
    challenge: 'Link Alice to the DEX.',
    expiresAt: '2026-11-30T20:00:00.000Z',
  };
}
