import {
  POOL_TEMPLATES,
  type DepositPreparation,
  type PartyChallenge,
  type SnapSwapPreparation,
  type SwapRecoveryPreparation,
  type SwapRequest,
  toSwapSettlementId,
  type WithdrawalPreparation,
} from '@canton-dex/shared';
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
    signDeposit: vi.fn<SnapWallet['signDeposit']>(),
    signSwap: vi.fn<SnapWallet['signSwap']>(),
    signSwapRecovery: vi.fn<SnapWallet['signSwapRecovery']>(),
    signWithdrawal: vi.fn<SnapWallet['signWithdrawal']>(),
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
    loadContract: vi.fn<Cip103Wallet['loadContract']>(),
    listHoldings: vi.fn<Cip103Wallet['listHoldings']>().mockResolvedValue([]),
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

export const cip103Deposit = {
  outcome: 'prepared',
  wallet: 'cip103',
  requestId: 'request',
  quote: {
    input: { poolId: 'pool', side: 'base', amount: '10', slippageBps: 50 },
    stateCid: 'state',
    baseAmount: '10',
    quoteAmount: '15',
    expectedLpAmount: '10',
    baseDecimals: 6,
    quoteDecimals: 6,
    minLpOut: '9.95',
    minRatio: '1.4925',
    maxRatio: '1.5075',
    settlementDeadline: '2099-01-01T00:00:00.000Z',
  },
  command: {
    partyId: 'trader',
    synchronizerId: 'sync',
    grantContractId: 'access',
    grantTemplateId: 'pkg:' + POOL_TEMPLATES.access,
    configCid: 'config',
    disclosedContracts: Object.entries(POOL_TEMPLATES).map(([contractId, template]) => ({
      contractId,
      templateId: 'pkg:' + template,
      createdEventBlob: 'blob',
    })),
  },
  instruments: { base: { admin: 'issuer', id: 'BASE' }, quote: { admin: 'issuer', id: 'QUOTE' } },
} satisfies DepositPreparation;

export const snapDeposit = {
  ...cip103Deposit,
  wallet: 'snap',
  holdings: { baseHoldingCid: 'base', quoteHoldingCid: 'quote' },
  snap: { preparedTransaction: 'prepared', hash: 'described', expiresAt: cip103Deposit.quote.settlementDeadline },
} satisfies DepositPreparation;

export const cip103Withdrawal = {
  outcome: 'prepared',
  wallet: 'cip103',
  requestId: 'request',
  quote: {
    input: { poolId: 'pool', lpAmount: '2', toleranceBps: 50 },
    stateCid: 'state',
    baseAmount: '10',
    quoteAmount: '15',
    minBaseOut: '9.95',
    minQuoteOut: '14.925',
    baseDecimals: 6,
    quoteDecimals: 6,
    settlementDeadline: '2099-01-01T00:00:00.000Z',
  },
  command: cip103Deposit.command,
  lpInstrument: { admin: 'dvv', id: 'lp:pool' },
} satisfies WithdrawalPreparation;

export const snapWithdrawal = {
  ...cip103Withdrawal,
  wallet: 'snap',
  holdings: { lpHoldingCid: 'lp' },
  snap: { preparedTransaction: 'prepared', hash: 'described', expiresAt: cip103Withdrawal.quote.settlementDeadline },
} satisfies WithdrawalPreparation;

const swapTerms = { requestId: 'swap', direction: 'BaseToQuote', amountIn: '10', minOut: '7.5' } as const;
export const snapSwap = {
  outcome: 'prepared',
  requestId: 'swap',
  poolId: 'pool',
  inputHoldingCid: 'base',
  command: cip103Deposit.command,
  snap: snapDeposit.snap,
  minDeadlineMs: 120000,
  maxDeadlineMs: 600000,
  terms: { ...swapTerms, settlementDeadline: cip103Deposit.quote.settlementDeadline },
} satisfies SnapSwapPreparation;
export const reviewedSwap = { poolId: 'pool', grantCid: snapSwap.command.grantContractId, terms: snapSwap.terms };
export const recordedSwap: SwapRequest = {
  ...reviewedSwap,
  partyId: snapSwap.command.partyId,
  inputAllocation: 'input',
  outputAllocation: 'output',
  inputReturned: false,
  outputReleased: false,
  swapId: toSwapSettlementId(snapSwap.terms),
  createdAt: '2026-01-01T00:00:00Z',
};
const allocation = { templateId: 'registry:Token:Allocation', createdEventBlob: 'allocation' };
export const snapRecovery = {
  inputAllocation: recordedSwap.inputAllocation,
  leg: 'input',
  reportedAtMs: Date.parse('2026-01-01T00:00:00Z'),
  commandId: 'withdraw-swap-hash',
  snap: snapDeposit.snap,
  synchronizerId: snapSwap.command.synchronizerId,
  allocationInterfaceId: 'pkg:Token:Allocation',
  disclosedContract: { ...allocation, contractId: recordedSwap.inputAllocation },
  signerFingerprint: '1220signer',
} satisfies SwapRecoveryPreparation;
