import { createDexClient } from './client.js';
import type { DexClientConfig } from './types/common.js';
import type {
  DepositPreparation,
  DepositQuote,
  DepositTerms,
  DepositRequest,
  LpPositions,
  WithdrawalPreparation,
  WithdrawalQuote,
  WithdrawalTerms,
  WithdrawalRequest,
} from './types/liquidity.js';
import type { Onboarding, OnboardingDocument } from './types/onboarding.js';
import type { PoolDetail, PoolProposal, PoolTerms } from './types/pool.js';
import type {
  PoolReserves,
  Settlement,
  SettlementMonitoring,
  SettlementPolicy,
  SettlementPreview,
} from './types/settlement.js';
import type { Swap, SwapPreparation, SwapQuote, SwapTerms } from './types/swap.js';
import type { TokenBalances, FaucetPreparation } from './types/token.js';

/** Request arguments captured by the injected fetch. */
export interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: RequestCredentials | undefined;
  redirect: RequestRedirect | undefined;
  signal: AbortSignal | undefined;
}

/** An injected fetch that records every call and answers with `reply`. */
export function recordFetch(reply: (call: RecordedCall) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: init?.body === undefined || init.body === null ? undefined : String(init.body),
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

export const PASSPORT: OnboardingDocument = {
  id: 'a1b2c3d4-0000-4000-8000-00000000000a',
  category: 'IDENTITY',
  fileName: 'passport.pdf',
  mediaType: 'application/pdf',
  sizeBytes: 182_311,
  simulated: true,
};

/** Completed onboarding fixture with all nullable fields populated. */
export const COMPLETED_ONBOARDING: Onboarding = {
  id: '7f1c3d9e-0000-4000-8000-000000000001',
  accountId: 'b2e4f6a8-0000-4000-8000-000000000002',
  application: {
    legalName: 'Sullivan Capital Partners LLC',
    countryCode: 'US',
    documents: [PASSPORT],
    documentReferences: [],
  },
  status: 'COMPLETED',
  partyMode: 'external',
  createdAt: '2026-09-16T08:30:00Z',
  review: {
    decision: 'APPROVED',
    approvedPoolIds: ['pool-usdc-eurc'],
    reviewedBy: 'c3d5e7f9-0000-4000-8000-000000000003',
    reviewedAt: '2026-09-16T09:15:00Z',
    partyHint: 'sullivan_capital',
  },
  party: {
    preparationId: 'd4e6f8a0-0000-4000-8000-000000000004',
    partyId: 'sullivan_capital::1220f4c1a977a',
    confirmed: true,
    publicKey: 'MCowBQYDK2VwAyEAdGVzdC1wdWJsaWMta2V5LWJ5dGVzLWZvci1maXh0dXJl',
    publicKeyFingerprint: '1220aa55cc',
    multiHash: '1220ffee01',
    synchronizerId: 'global-domain::1220abcd',
    status: 'CONFIRMED',
    participantId: 'venue-participant::1220a13',
    topologyTransactions: ['CgUKA2Fh', 'CgUKA2Ji'],
  },
  ledgerSteps: [
    {
      key: 'attestation',
      commandId: 'e5f7a9b1-0000-4000-8000-000000000005',
      status: 'CONFIRMED',
      contractId: '00abc123',
      updateId: '1220update01',
      issuer: 'venue-operator::1220beef',
    },
    {
      key: 'access:pool-usdc-eurc',
      commandId: 'f6a8b0c2-0000-4000-8000-000000000006',
      status: 'CONFIRMED',
      contractId: '00def456',
      updateId: '1220update02',
      issuer: 'venue-operator::1220beef',
    },
  ],
  suggestedPartyHint: 'sullivan_capital',
};

/** New application with no review, party preparation, or ledger steps. */
export const NEW_ONBOARDING: Onboarding = {
  id: '7f1c3d9e-0000-4000-8000-000000000007',
  accountId: 'b2e4f6a8-0000-4000-8000-000000000002',
  application: {
    legalName: 'Acme Trading Ltd',
    countryCode: 'PT',
    documents: [PASSPORT],
    documentReferences: [],
  },
  status: 'AWAITING_REVIEW_AND_PARTY',
  partyMode: 'external',
  createdAt: '2026-09-17T22:12:00Z',
  review: null,
  party: null,
  ledgerSteps: [],
  suggestedPartyHint: 'acme_trading',
};

/** Empty pool terms configured by the DVV. */
export const POOL_TERMS: PoolTerms = {
  dvv: 'dvv::1220dvv',
  baseInstrumentId: { admin: 'issuer-usdc::1220usdc', id: 'USDC' },
  quoteInstrumentId: { admin: 'issuer-eurc::1220eurc', id: 'EURC' },
  baseAccount: { owner: 'dvv::1220dvv', provider: null, id: 'pool-usdc-eurc-base' },
  quoteAccount: { owner: 'dvv::1220dvv', provider: null, id: 'pool-usdc-eurc-quote' },
  lpTokenInstrumentId: { admin: 'dvv::1220dvv', id: 'LP-USDC-EURC' },
  feeBps: '30',
  baseReserve: '0.0000000000',
  quoteReserve: '0.0000000000',
  lpTokenSupply: '0.0000000000',
  initialRatio: '0.9200000000',
};

/** Pending pool proposal awaiting a DVV decision. */
export const PENDING_PROPOSAL: PoolProposal = {
  proposalId: 'a7c9e1f3-0000-4000-8000-00000000000b',
  name: 'USDC / EURC',
  settings: {
    dvv: POOL_TERMS.dvv,
    baseInstrumentId: POOL_TERMS.baseInstrumentId,
    quoteInstrumentId: POOL_TERMS.quoteInstrumentId,
    feeBps: POOL_TERMS.feeBps,
  },
  status: 'PENDING',
  decisionPending: false,
  createdAt: '2026-09-18T10:00:00Z',
  updatedAt: '2026-09-18T10:00:05Z',
  proposedBy: 'venue-operator::1220beef',
  proposalCid: '00proposal0001',
  factoryId: '00factory0001',
  poolId: null,
  updateId: '1220update10',
  error: null,
};

/** Pool proposal after DVV acceptance and pool creation. */
export const CREATED_PROPOSAL: PoolProposal = {
  ...PENDING_PROPOSAL,
  status: 'CREATED',
  updatedAt: '2026-09-18T10:04:00Z',
  poolId: '00pool0001',
  updateId: '1220update11',
};

export const POOL_DETAIL: PoolDetail = {
  poolId: '00pool0001',
  name: 'USDC / EURC',
  settings: POOL_TERMS,
  configId: '00config0001',
  stateId: '00state0001',
  packageId: '1220package01',
  createdAt: '2026-09-18T10:04:00Z',
  updatedAt: '2026-09-18T10:04:00Z',
  paused: false,
  pausedAt: null,
};

const BTC = { admin: 'issuer::1220iss', id: 'BTC' };
const USDC = { admin: 'issuer::1220iss', id: 'USDC' };

const SWAP_TERMS: SwapTerms = {
  poolId: '00pool0001',
  poolName: 'BTC / USDC',
  trader: 'sullivan_capital::1220f4c1a977a',
  direction: 'BaseToQuote',
  inputInstrument: BTC,
  outputInstrument: USDC,
  amountIn: '0.05',
  expectedOut: '2961.474103',
  feeAmount: '0.00015',
  minOut: '2946.666732',
  settlementDeadline: '2026-09-19T12:10:00Z',
};

/** Swap quote fixture with the minimum output the trader signs. */
export const SWAP_QUOTE: SwapQuote = {
  quoteId: 'bb111111-0000-4000-8000-00000000000c',
  ...SWAP_TERMS,
  slippageBps: 50,
  stateId: '00state0001',
  quoteExpiresAt: '2026-09-19T12:00:30Z',
};

/** Wallet preparation with a 32-byte base64 hash under scheme V3. */
export const SWAP_PREPARATION: SwapPreparation = {
  preparationId: 'cc222222-0000-4000-8000-00000000000d',
  swapId: 'dd333333-0000-4000-8000-00000000000e',
  action: 'SUBMIT',
  terms: { ...SWAP_TERMS },
  preparedTransactionHash: 'ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA=',
  hashEncoding: 'base64',
  hashingSchemeVersion: 3,
  partyId: SWAP_QUOTE.trader,
  publicKeyFingerprint: '1220aa55cc',
  expiresAt: '2026-09-19T12:00:45Z',
};

/** Swap with confirmed allocations, queued for settlement. */
export const QUEUED_SWAP: Swap = {
  swapId: SWAP_PREPARATION.swapId,
  quoteId: SWAP_QUOTE.quoteId,
  ...SWAP_TERMS,
  status: 'READY',
  arrivalSequence: 7,
  createdAt: '2026-09-19T12:00:10Z',
  submittedAt: '2026-09-19T12:00:12Z',
  updatedAt: '2026-09-19T12:00:15Z',
  settlementId: null,
  amountOut: null,
  allocationCids: ['00alloc0001', '00alloc0002'],
  updateId: '1220update20',
  errorCode: null,
  error: null,
  canWithdraw: false,
};

const LP = { admin: 'dvv::1220dvv', id: 'LP-BTC-USDC' };

const DEPOSIT_TERMS: DepositTerms = {
  poolId: '00pool0001',
  poolName: 'BTC / USDC',
  trader: SWAP_QUOTE.trader,
  baseInstrument: BTC,
  quoteInstrument: USDC,
  lpInstrument: LP,
  mode: 'INITIAL',
  maxBaseAmount: '5',
  maxQuoteAmount: '300000',
  expectedBaseAmount: '5',
  expectedQuoteAmount: '300000',
  expectedBaseRefund: '0',
  expectedQuoteRefund: '0',
  expectedLpOut: '1224.7448712915',
  minLpOut: '1218.6211469350',
  minRatio: '59700',
  maxRatio: '60300',
  initialMinimumLp: '0.0000001',
  settlementDeadline: '2026-09-19T12:10:00Z',
};

/** Initial deposit quote at the configured pool ratio. */
export const DEPOSIT_QUOTE: DepositQuote = {
  quoteId: 'aa666666-0000-4000-8000-000000000011',
  ...DEPOSIT_TERMS,
  slippageBps: 50,
  stateId: '00state0001',
  quoteExpiresAt: '2026-09-19T12:00:30Z',
};

/** One hash for the three allocations a deposit makes. */
export const DEPOSIT_PREPARATION: DepositPreparation = {
  preparationId: 'bb777777-0000-4000-8000-000000000012',
  requestId: 'cc888888-0000-4000-8000-000000000013',
  action: 'SUBMIT',
  terms: { ...DEPOSIT_TERMS },
  preparedTransactionHash: 'ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA=',
  hashEncoding: 'base64',
  hashingSchemeVersion: 3,
  partyId: SWAP_QUOTE.trader,
  publicKeyFingerprint: '1220aa55cc',
  expiresAt: '2026-09-19T12:00:45Z',
  recoveryEffects: [],
};

/** Deposit with confirmed allocations, queued for settlement. */
export const QUEUED_DEPOSIT: DepositRequest = {
  requestId: DEPOSIT_PREPARATION.requestId,
  quoteId: DEPOSIT_QUOTE.quoteId,
  kind: 'DEPOSIT',
  terms: DEPOSIT_PREPARATION.terms,
  result: null,
  status: 'READY',
  arrivalSequence: 8,
  createdAt: '2026-09-19T12:00:10Z',
  submittedAt: '2026-09-19T12:00:12Z',
  updatedAt: '2026-09-19T12:00:15Z',
  settlementId: null,
  allocationCids: ['00alloc0011', '00alloc0012', '00alloc0013'],
  updateId: '1220update30',
  errorCode: null,
  error: null,
  canRecover: false,
};

const WITHDRAWAL_TERMS: WithdrawalTerms = {
  poolId: '00pool0001',
  poolName: 'BTC / USDC',
  trader: SWAP_QUOTE.trader,
  baseInstrument: BTC,
  quoteInstrument: USDC,
  lpInstrument: LP,
  lpAmount: '100',
  expectedBaseOut: '0.4082482905',
  expectedQuoteOut: '24494.8974278318',
  minBaseOut: '0.4062070490',
  minQuoteOut: '24372.4229406926',
  settlementDeadline: '2026-09-19T13:10:00Z',
};

export const WITHDRAWAL_QUOTE: WithdrawalQuote = {
  quoteId: 'dd999999-0000-4000-8000-000000000014',
  ...WITHDRAWAL_TERMS,
  slippageBps: 50,
  stateId: '00state0002',
  quoteExpiresAt: '2026-09-19T13:00:30Z',
};

export const WITHDRAWAL_PREPARATION: WithdrawalPreparation = {
  preparationId: 'ee000000-0000-4000-8000-000000000015',
  requestId: 'ff000000-0000-4000-8000-000000000016',
  action: 'SUBMIT',
  terms: { ...WITHDRAWAL_TERMS },
  preparedTransactionHash: 'ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA=',
  hashEncoding: 'base64',
  hashingSchemeVersion: 3,
  partyId: SWAP_QUOTE.trader,
  publicKeyFingerprint: '1220aa55cc',
  expiresAt: '2026-09-19T13:00:45Z',
  recoveryEffects: [],
};

/** Settled withdrawal with the LP burned and token amounts paid. */
export const SETTLED_WITHDRAWAL: WithdrawalRequest = {
  requestId: WITHDRAWAL_PREPARATION.requestId,
  quoteId: WITHDRAWAL_QUOTE.quoteId,
  kind: 'WITHDRAW',
  terms: WITHDRAWAL_PREPARATION.terms,
  result: {
    actualLpBurned: '100',
    actualBaseOut: '0.4082482905',
    actualQuoteOut: '24494.8974278318',
  },
  status: 'SETTLED',
  arrivalSequence: 9,
  createdAt: '2026-09-19T13:00:10Z',
  submittedAt: '2026-09-19T13:00:12Z',
  updatedAt: '2026-09-19T13:01:04Z',
  settlementId: 'ee444444-0000-4000-8000-000000000017',
  allocationCids: ['00alloc0021', '00alloc0022', '00alloc0023'],
  updateId: '1220update31',
  errorCode: null,
  error: null,
  canRecover: false,
};

export const POSITIONS: LpPositions = {
  items: [
    {
      poolId: '00pool0001',
      poolName: 'BTC / USDC',
      baseInstrument: BTC,
      quoteInstrument: USDC,
      lpInstrument: LP,
      availableLp: '1124.7448712915',
      allocatedLp: '0',
      totalLp: '1124.7448712915',
      lpTokenSupply: '1124.7448713915',
      share: '0.9999999999',
      baseValue: '4.5917517095',
      quoteValue: '275505.1025721682',
    },
  ],
  asOfOffset: 4822,
};

export const RESERVES_BEFORE: PoolReserves = {
  stateId: '00state0001',
  baseReserve: '5',
  quoteReserve: '300000',
  spotPrice: '60000',
  invariant: '1500000',
};

export const RESERVES_AFTER: PoolReserves = {
  stateId: '00state0002',
  baseReserve: '5.05',
  quoteReserve: '297038.525897',
  spotPrice: '58819.5100786139',
  invariant: '1500044.55577985',
};

export const CONFIRMED_SETTLEMENT: Settlement = {
  settlementId: 'ee444444-0000-4000-8000-00000000000f',
  poolId: '00pool0001',
  trigger: 'MANUAL',
  status: 'CONFIRMED',
  requests: [{ type: 'swap', requestId: QUEUED_SWAP.swapId }],
  fills: [
    {
      type: 'swap',
      requestId: QUEUED_SWAP.swapId,
      amountOut: '2961.474103',
      outputInstrument: USDC,
    },
  ],
  before: RESERVES_BEFORE,
  after: RESERVES_AFTER,
  policyVersion: 4,
  createdAt: '2026-09-19T12:01:00Z',
  updatedAt: '2026-09-19T12:01:04Z',
  updateId: '1220update21',
  errorCode: null,
  error: null,
  retryOf: null,
};

export const SWAP_POLICY: SettlementPolicy = {
  poolId: '00pool0001',
  type: 'swap',
  automaticEnabled: false,
  batchSize: 5,
  maxBatchSize: 10,
  version: 4,
  updatedAt: '2026-09-19T11:30:00Z',
};

export const DEPOSIT_POLICY: SettlementPolicy = {
  ...SWAP_POLICY,
  type: 'deposit',
  automaticEnabled: true,
  batchSize: 3,
  version: 2,
};

export const WITHDRAW_POLICY: SettlementPolicy = { ...SWAP_POLICY, type: 'withdraw', batchSize: 8, version: 7 };

export const MONITORING: SettlementMonitoring = {
  poolId: '00pool0001',
  // Policy order follows queue names independently of the UI's display order.
  policies: [DEPOSIT_POLICY, SWAP_POLICY, WITHDRAW_POLICY],
  readyCount: 3,
  pendingCount: 4,
  blockedRequest: null,
  blockedReason: null,
  oldestSubmittedAt: '2026-09-19T11:58:00Z',
  nearestDeadline: '2026-09-19T12:10:00Z',
  activeSettlement: null,
  pool: {
    poolId: '00pool0001',
    version: '00state0001:00config0001',
    reserves: RESERVES_BEFORE,
    lpTokenSupply: '1224.7448713915',
    initialRatio: '60000',
    feeBps: '30',
    health: 'READY',
    reason: null,
    paused: false,
    pausedAt: null,
    observedAt: '2026-09-19T12:00:20Z',
    ledgerOffset: 4821,
  },
};

const PROJECTED_BEFORE = {
  baseReserve: RESERVES_BEFORE.baseReserve,
  quoteReserve: RESERVES_BEFORE.quoteReserve,
  lpTokenSupply: '1224.7448713915',
  spotPrice: RESERVES_BEFORE.spotPrice,
  invariant: RESERVES_BEFORE.invariant,
};

const PROJECTED_AFTER = {
  baseReserve: RESERVES_AFTER.baseReserve,
  quoteReserve: RESERVES_AFTER.quoteReserve,
  lpTokenSupply: '1224.7448713915',
  spotPrice: RESERVES_AFTER.spotPrice,
  invariant: RESERVES_AFTER.invariant,
};

/** Preview with a valid swap followed by a swap below its signed minimum. */
export const SETTLEMENT_PREVIEW: SettlementPreview = {
  selection: {
    type: 'swap',
    retryOf: null,
    stateVersion: MONITORING.pool.version,
    policyVersion: SWAP_POLICY.version,
    requests: [
      { type: 'swap', requestId: QUEUED_SWAP.swapId },
      { type: 'swap', requestId: 'dd333333-0000-4000-8000-000000000019' },
    ],
  },
  pool: MONITORING.pool,
  steps: [
    {
      request: { type: 'swap', requestId: QUEUED_SWAP.swapId },
      status: 'VALID',
      fill: { type: 'swap', requestId: QUEUED_SWAP.swapId, amountOut: '2961.474103', outputInstrument: USDC },
      before: PROJECTED_BEFORE,
      after: PROJECTED_AFTER,
      outputs: [{ instrument: USDC, amount: '2961.474103', minimum: '2946.666732', headroomBps: '50' }],
      errorCode: null,
      error: null,
    },
    {
      request: { type: 'swap', requestId: 'dd333333-0000-4000-8000-000000000019' },
      status: 'BLOCKED',
      fill: null,
      before: PROJECTED_AFTER,
      after: null,
      outputs: [{ instrument: USDC, amount: '2902.1', minimum: '2940', headroomBps: '-130.6' }],
      errorCode: 'MIN_OUT_NOT_MET',
      error: 'Output is below the signed minimum at the projected reserves',
    },
  ],
  activeSettlementId: null,
  executable: false,
};

export const BALANCES: TokenBalances = {
  balances: [
    { instrument: BTC, symbol: 'BTC', decimals: 8, available: '0.1', locked: '0', total: '0.1' },
    {
      instrument: USDC,
      symbol: 'USDC',
      decimals: 6,
      available: '9500',
      locked: '500',
      total: '10000',
    },
  ],
  asOfOffset: 4821,
};

export const FAUCET_PREPARATION: FaucetPreparation = {
  preparationId: 'ff555555-0000-4000-8000-000000000010',
  preparedTransactionHash: 'ESIzRFVmd4iZqrvM3e7/ABEiM0RVZneImaq7zN3u/wA=',
  hashEncoding: 'base64',
  hashingSchemeVersion: 3,
  partyId: SWAP_QUOTE.trader,
  publicKeyFingerprint: '1220aa55cc',
  expiresAt: '2026-09-19T12:05:00Z',
  amounts: [
    { instrument: USDC, symbol: 'USDC', decimals: 6, amount: '10000' },
    { instrument: BTC, symbol: 'BTC', decimals: 8, amount: '0.1' },
  ],
};
