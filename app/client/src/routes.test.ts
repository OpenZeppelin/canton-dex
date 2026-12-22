import { describe, expect, it, vi } from 'vitest';
import type {
  DepositRequest,
  Onboarding,
  PoolSummary,
  Position,
  ReviewDecision,
  SwapSnapshot,
} from '@canton-dex/shared';
import type { DexClient } from './client.js';
import {
  cip103Deposit,
  cip103Withdrawal,
  createClientAnswering,
  createClientWith,
  createJsonResponse,
  snapRecovery,
} from './test-support.js';

const onboarding: Onboarding = {
  id: '7f1c3d9e-0000-4000-8000-000000000001',
  accountId: 'trader',
  application: {
    legalName: 'Acme Trading Ltd',
    countryCode: 'PT',
    documents: [
      {
        id: 'passport',
        category: 'IDENTITY',
        fileName: 'passport.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 123,
        simulated: true,
      },
    ],
  },
  status: 'AWAITING_REVIEW_AND_PARTY',
  createdAt: '2026-09-17T22:12:00Z',
  review: null,
  party: null,
  pendingPartyChallenge: null,
  verifiedPartyId: null,
  ledgerSteps: [],
  suggestedPartyHint: 'dex_acme',
};
const review: ReviewDecision = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };
const id = '../admin?x#y';
const encodedId = '..%2Fadmin%3Fx%23y';
const requestId = '7f1c3d9e-0000-4000-8000-000000000002';
const { quote } = cip103Deposit;
const depositRoutes: [string, (client: DexClient, id: string) => Promise<unknown>][] = [
  ['prepareDeposit', (client, id) => client.depositRequests.prepareDeposit(id, quote)],
  ['submitDeposit', (client, id) => client.depositRequests.submitDeposit(id, { signature: 'signed' })],
  ['reconcileDeposit', (client, id) => client.depositRequests.reconcileDeposit(id)],
];

it('looks up a page of faucet receipts with one request', async () => {
  const grantIds = ['claimed', 'pending'];
  const receipts = [{ grantId: 'claimed', amounts: [{ instrumentId: 'BASE', amount: '10' }] }];
  const { client, calls } = createClientWith(receipts);
  await expect(client.faucet.listClaims(grantIds)).resolves.toEqual(receipts);
  expect(calls).toMatchObject([
    { method: 'POST', url: 'https://venue.example.com/v1/faucet/claims/status', body: JSON.stringify({ grantIds }) },
  ]);
});

describe('pool proposals', () => {
  const route = 'https://venue.example.com/v1/admin/pool-proposals';
  const terms = {
    operator: 'operator',
    dvv: 'dvv',
    factoryCid: 'factory',
    registryCid: 'rules',
    base: { admin: 'dvv', id: 'dCBTC', decimals: 6, amount: '0.1' },
    quote: { admin: 'dvv', id: 'deXAU', decimals: 6, amount: '2.5' },
    feeBps: 30,
    settlementDeadline: '2026-12-15T12:00:00.000Z',
  };

  const { operator, dvv, factoryCid, registryCid, settlementDeadline } = terms;
  const options = { operator, dvv, factoryCid, registryCid, settlementDeadline, tokens: [], reviewUntilMs: 1 };

  it.each([
    [
      'token precision',
      'loadPoolProposalOptions',
      { ...options, tokens: [{ admin: dvv, id: 'silver', decimals: 11 }] },
    ],
    ['proposal list', 'listPoolProposals', {}],
    ['seed state', 'listPoolProposals', [{ ...terms, requestId, status: 'EXPIRED', seed: { base: 'spent' } }]],
    [
      'proposal deadline',
      'listPoolProposals',
      [{ ...terms, requestId, status: 'PENDING', seed: null, settlementDeadline: 'invalid' }],
    ],
  ] as const)('rejects an invalid %s', async (_, method, body) => {
    const { client } = createClientWith(body);
    await expect(client.admin[method]()).rejects.toMatchObject({ kind: 'response' });
  });

  it('loads options, reviews and authorizes the same terms, then lists pending proposals', async () => {
    const proposals = [{ ...terms, requestId, status: 'PENDING', seed: null }];
    const { client, calls } = createClientAnswering(({ url }) =>
      createJsonResponse(200, url === route ? proposals : url.endsWith('/options') ? options : { requestId }),
    );
    await expect(client.admin.loadPoolProposalOptions()).resolves.toEqual(options);
    const review = await client.admin.reviewPoolProposal(requestId.toUpperCase(), terms);
    expect(review).toEqual({ requestId });
    await expect(client.admin.authorizePoolProposal(review.requestId, terms)).resolves.toEqual({ requestId });
    await expect(client.admin.listPoolProposals()).resolves.toEqual(proposals);
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', route + '/options', undefined],
      ['POST', route + '/' + requestId.toUpperCase() + '/review', JSON.stringify(terms)],
      ['PUT', route + '/' + requestId + '/authorization', JSON.stringify(terms)],
      ['GET', route, undefined],
    ]);
  });

  it.each([
    ['another request', { requestId: id }, 200, 'response'],
    ['a pair conflict', { detail: 'Pair unavailable' }, 409, 'http'],
  ] as const)('rejects %s', async (_label, body, status, kind) => {
    const { client } = createClientWith(body, status);
    await expect(client.admin.reviewPoolProposal(requestId, terms)).rejects.toMatchObject({ kind });
    await expect(client.admin.authorizePoolProposal(requestId, terms)).rejects.toMatchObject({ kind });
  });

  it('lists proposals with their seeds and requests withdrawals by request ID and side only', async () => {
    const seed = {
      base: 'locked',
      quote: 'unfunded',
      recoverAfterMs: Date.parse(settlementDeadline),
      canRecover: true,
    };
    const proposal = { ...terms, requestId, status: 'UNPUBLISHED', seed };
    const { client, calls } = createClientAnswering(({ method }) =>
      createJsonResponse(200, method === 'GET' ? [proposal] : { requestId }),
    );
    await expect(client.admin.listPoolProposals()).resolves.toEqual([proposal]);
    await client.admin.recoverPoolSeed(requestId, { side: 'base' });
    await client.admin.withdrawPoolProposal(requestId);
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', route, undefined],
      ['POST', route + '/' + requestId + '/recovery', JSON.stringify({ side: 'base' })],
      ['POST', route + '/' + requestId + '/withdraw', undefined],
    ]);
  });

  const reviewId = 'review';
  const decision = { proposalCid: id, reviewId };
  const proposal = { ...terms, requestId, proposalCid: id, provider: operator, reviewUntilMs: 1, reviewId };

  it('lists proposals for the DVV and sends only the proposal CID and review ID for each decision', async () => {
    const reviews = [proposal, { ...proposal, proposalCid: 'external', reviewId: null }];
    const accepted = { proposalCid: id, poolId: 'pool' };
    const rejected = { proposalCid: id };
    const { client, calls } = createClientAnswering(({ method, url }) =>
      createJsonResponse(200, method === 'GET' ? reviews : url.endsWith('/accept') ? accepted : rejected),
    );
    await expect(client.governance.listPoolProposalReviews()).resolves.toEqual(reviews);
    await expect(client.governance.acceptPoolProposal(proposal)).resolves.toEqual(accepted);
    await expect(client.governance.rejectPoolProposal(proposal)).resolves.toEqual(rejected);
    const path = 'https://venue.example.com/v1/governance/pool-proposals';
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', path, undefined],
      ['POST', `${path}/accept`, JSON.stringify(decision)],
      ['POST', `${path}/reject`, JSON.stringify(decision)],
    ]);
  });

  it('rejects a proposal review with an invalid deadline', async () => {
    const { client } = createClientWith([{ ...proposal, settlementDeadline: 'invalid' }]);
    await expect(client.governance.listPoolProposalReviews()).rejects.toMatchObject({ kind: 'response' });
  });

  it.each([
    ['another proposal', { proposalCid: 'other', poolId: 'pool' }, 200, 'response'],
    ['an outdated review', { detail: 'Review changed' }, 409, 'http'],
  ] as const)('rejects a decision with %s', async (_label, body, status, kind) => {
    const { client } = createClientWith(body, status);
    await expect(client.governance.acceptPoolProposal(decision)).rejects.toMatchObject({ kind });
    await expect(client.governance.rejectPoolProposal(decision)).rejects.toMatchObject({ kind });
  });

  it.each([
    ['another proposal', { proposalCid: 'other' }],
    ['a pool acceptance', { proposalCid: id, poolId: 'pool' }],
  ] as const)('does not confirm a rejection when the venue returns %s', async (_label, body) => {
    const { client } = createClientWith(body);
    await expect(client.governance.rejectPoolProposal(decision)).rejects.toMatchObject({ kind: 'response' });
  });
});

it('returns every reported pool and its access status from the authenticated catalogue', async () => {
  const pools: PoolSummary[] = [
    {
      poolId: 'bitcoin-pool',
      name: 'dCBTC/cUSDC',
      baseSymbol: 'dCBTC',
      quoteSymbol: 'cUSDC',
      baseAdmin: 'dvv',
      quoteAdmin: 'dvv',
      baseDecimals: 8,
      quoteDecimals: 6,
      hasPoolAccess: true,
      spotPrice: '1.125',
      lpSymbol: 'lp:bitcoin-pool',
      lpAdmin: 'dvv',
      reserves: { baseReserve: '1000', quoteReserve: '1125', lpTokenSupply: '1060.6601717798', lockedSupply: '1000' },
      paused: false,
    },
    {
      poolId: 'gold-pool',
      name: 'deXAU/cUSDC',
      baseSymbol: 'deXAU',
      quoteSymbol: 'cUSDC',
      baseAdmin: 'dvv',
      quoteAdmin: 'dvv',
      baseDecimals: 3,
      quoteDecimals: 6,
      hasPoolAccess: false,
      spotPrice: null,
      lpSymbol: 'lp:gold-pool',
      lpAdmin: 'dvv',
      reserves: null,
      paused: true,
    },
  ];
  const { client, calls } = createClientWith(pools);
  await expect(client.pools.listPools()).resolves.toEqual(pools);
  expect(calls).toMatchObject([
    {
      method: 'GET',
      url: 'https://venue.example.com/v1/pools',
      headers: { authorization: 'Bearer token' },
      body: undefined,
    },
  ]);
});

it('lists the trader’s positions with their share and redemption value', async () => {
  const positions: Position[] = [
    {
      poolId: 'bitcoin-pool',
      lpAvailable: '7.5055534994',
      lpLocked: '0',
      share: '0.0415335463',
      redemption: { baseAmount: '4.333333', quoteAmount: '12.999999' },
    },
  ];
  const { client, calls } = createClientWith(positions);
  await expect(client.positions.listPositions()).resolves.toEqual(positions);
  expect(calls).toMatchObject([
    { method: 'GET', url: 'https://venue.example.com/v1/positions', headers: { authorization: 'Bearer token' } },
  ]);
});

describe('swap snapshots', () => {
  const disclosedState = { contractId: 'state', templateId: 'pkg:Pool:PoolState', createdEventBlob: 'YmxvYg==' };
  const snapshot: SwapSnapshot = {
    poolId: id,
    stateCid: disclosedState.contractId,
    disclosedState,
    baseReserve: '100',
    quoteReserve: '300',
    baseDecimals: 6,
    quoteDecimals: 6,
    feeBps: 30,
    minDeadlineMs: 120_000,
    maxDeadlineMs: 3_600_000,
    reportedAtMs: Date.UTC(2026, 11, 9, 10),
  };

  it('requests only the selected pool and returns the venue-reported state', async () => {
    const { client, calls } = createClientWith(snapshot);
    const { signal } = new AbortController();
    await expect(client.swaps.loadSwapSnapshot(id, { signal })).resolves.toEqual(snapshot);
    expect(calls).toMatchObject([
      {
        method: 'GET',
        url: `https://venue.example.com/v1/swaps/snapshot?poolId=${encodedId}`,
        body: undefined,
        headers: { authorization: 'Bearer token' },
        signal,
      },
    ]);
  });

  it.each([
    ['pool', { poolId: 'other' }],
    ['state', { stateCid: 'other' }],
    ['disclosure', { disclosedState: null }],
    ['template', { disclosedState: { ...disclosedState, templateId: 'pkg:Pool:PoolConfig' } }],
    ['blob', { disclosedState: { ...disclosedState, createdEventBlob: '' } }],
    ['deadline range', { maxDeadlineMs: 119_999 }],
    ['venue time', { reportedAtMs: -1 }],
  ])('rejects a mismatched or missing %s', async (_, change) => {
    const { client } = createClientWith({ ...snapshot, ...change });
    await expect(client.swaps.loadSwapSnapshot(id)).rejects.toMatchObject({ kind: 'response' });
  });
});

it('sends only the grant and the settlement deadline when checking a swap', async () => {
  const { client, calls } = createClientWith({ requestId, outcome: 'pending' });
  const query = { grantCid: id, settlementDeadline: quote.settlementDeadline };
  await client.swaps.reconcileSwapRequest(requestId, query);
  const url = `https://venue.example.com/v1/swap-requests/${requestId}/status?${new URLSearchParams(query).toString()}`;
  expect(calls).toMatchObject([{ url, method: 'GET' }]);
});

it.each<[string, (swaps: DexClient['swaps']) => Promise<unknown>, object]>([
  ['another pool', (s) => s.loadSwapAuthorization(id), { poolId: 'other' }],
  [
    'another command',
    (s) => s.submitSwapRecovery(snapRecovery, { signature: 'signed' }),
    { requestId, outcome: 'confirmed' },
  ],
  [
    'an unknown status',
    (s) => s.reconcileSwapRequest(id, { grantCid: 'grant' }),
    { requestId: id, outcome: 'submitted' },
  ],
  ['another leg', (s) => s.loadSwapRecovery(id, 'input'), { inputAllocation: id, leg: 'output', reportedAtMs: 1 }],
  ['no venue clock', (s) => s.listOwnSwapRequests(), { items: [], nextCursor: null }],
])('rejects a swap response with %s', async (_, call, response) => {
  await expect(call(createClientWith(response).client.swaps)).rejects.toMatchObject({ kind: 'response' });
});

it('addresses recovery by allocation and leg, and checks the receipt against its command ID', async () => {
  const prepared = { ...snapRecovery, inputAllocation: id };
  const receipt = { requestId: prepared.commandId, outcome: 'confirmed' };
  const { client, calls } = createClientAnswering(({ url }) =>
    createJsonResponse(200, url.endsWith('/prepare') ? prepared : receipt),
  );
  const recovery = await client.swaps.prepareSwapRecovery(id, 'input');
  await expect(client.swaps.submitSwapRecovery(recovery, { signature: 'signed' })).resolves.toEqual(receipt);
  expect(calls[1]?.url).toContain(`/recovery/submit?inputAllocation=${encodedId}&leg=input`);
});

it('encodes an opaque recovery ID and correlates the allocation to its leg', async () => {
  const recovery = { inputAllocation: id, leg: 'output', reportedAtMs: 1 };
  const { client, calls } = createClientWith(recovery);
  await expect(client.swaps.loadSwapRecovery(id, 'output')).resolves.toEqual(recovery);
  expect(calls[0]?.url).toContain(`/recovery?inputAllocation=${encodedId}&leg=output`);
});

describe('withdrawal requests', () => {
  const input = { poolId: 'bitcoin-pool', lpAmount: '7.5055534994', toleranceBps: 50 };

  it('pages through the operator’s list with search and cursor', async () => {
    const listed = {
      ...input,
      requestId,
      traderAccountId: 'trader',
      partyId: 'trader::party',
      status: 'pending',
      createdAt: onboarding.createdAt,
    };
    const page = { items: [listed], nextCursor: null, pools: [] };
    const { client, calls } = createClientWith(page);
    await expect(
      client.withdrawalRequests.listWithdrawalRequests({ cursor: requestId, search: 'BTC & co' }),
    ).resolves.toEqual(page);
    expect(calls.map(({ method, url }) => [method, url])).toEqual([
      ['GET', `https://venue.example.com/v1/withdrawal-requests?cursor=${requestId}&search=BTC+%26+co`],
    ]);
  });

  const withdrawalQuote = cip103Withdrawal.quote;

  it('sends the reviewed withdrawal quote unchanged, then checks the status of the same request', async () => {
    const confirmed = { requestId, outcome: 'confirmed', result: { outcome: 'queued' } };
    const { client, calls } = createClientAnswering(({ url }) =>
      createJsonResponse(200, url.endsWith('/quote') ? withdrawalQuote : confirmed),
    );
    await client.withdrawalRequests.quoteWithdrawal(withdrawalQuote.input);
    await client.withdrawalRequests.prepareWithdrawal(requestId, withdrawalQuote);
    await client.withdrawalRequests.submitWithdrawal(requestId, { signature: 'signed' });
    await expect(client.withdrawalRequests.reconcileWithdrawal(requestId)).resolves.toEqual(confirmed);
    const path = '/v1/withdrawal-requests';
    expect(calls.map((c) => [c.method, new URL(c.url).pathname, c.body])).toEqual([
      ['POST', path + '/quote', JSON.stringify(withdrawalQuote.input)],
      ['PUT', path + '/' + requestId + '/prepare', JSON.stringify(withdrawalQuote)],
      ['POST', path + '/' + requestId + '/submit', JSON.stringify({ signature: 'signed' })],
      ['GET', path + '/' + requestId, undefined],
    ]);
  });

  it.each([
    ['a different LP amount', { input: { ...withdrawalQuote.input, lpAmount: '3' } }, 'a different withdrawal quote'],
    ['a minimum outside its limits', { minBaseOut: '9' }, 'a withdrawal quote outside its limits'],
  ])('rejects a withdrawal quote with %s', async (_, change, message) => {
    const { client } = createClientWith({ ...withdrawalQuote, ...change });
    await expect(client.withdrawalRequests.quoteWithdrawal(withdrawalQuote.input)).rejects.toMatchObject({
      kind: 'response',
      message: `The venue returned ${message}.`,
    });
  });

  it.each([
    ['for another request', { requestId: 'another-request', outcome: 'pending' }],
    ['without its result', { requestId, outcome: 'confirmed' }],
    ['with an unknown result', { requestId, outcome: 'confirmed', result: { outcome: 'refunded' } }],
    ['with an unknown outcome', { requestId, outcome: 'submitted' }],
  ])('rejects a withdrawal status %s', async (_, status) => {
    const { client } = createClientWith(status);
    await expect(client.withdrawalRequests.reconcileWithdrawal(requestId)).rejects.toMatchObject({ kind: 'response' });
  });
});

describe('deposit requests', () => {
  const depositRequest: DepositRequest = {
    status: 'pending',
    poolId: 'bitcoin-pool',
    baseAmount: '0.0000000001',
    quoteAmount: '9007199254740993.1245',
    requestId,
    traderAccountId: 'trader',
    partyId: 'trader::party',
    createdAt: onboarding.createdAt,
  };

  it('sends the reviewed quote unchanged, then checks the status of the same request', async () => {
    const settled = { baseAmount: '1', quoteAmount: '2', lpAmount: '3', settledAt: onboarding.createdAt };
    const confirmed = { requestId, outcome: 'confirmed', result: { outcome: 'settled', ...settled } };
    const { client, calls } = createClientAnswering(({ url }) =>
      createJsonResponse(200, url.endsWith('/quote') ? quote : confirmed),
    );
    const { signal } = new AbortController();
    await client.depositRequests.quoteDeposit(quote.input, { signal });
    await client.depositRequests.prepareDeposit(requestId, quote, { signal });
    await client.depositRequests.submitDeposit(requestId, { signature: 'signed' }, { signal });
    await expect(client.depositRequests.reconcileDeposit(requestId, { signal })).resolves.toEqual(confirmed);
    const path = '/v1/deposit-requests';
    expect(calls.map((c) => [c.method, new URL(c.url).pathname, c.body, c.signal])).toEqual([
      ['POST', path + '/quote', JSON.stringify(quote.input), signal],
      ['PUT', path + '/' + requestId + '/prepare', JSON.stringify(quote), signal],
      ['POST', path + '/' + requestId + '/submit', JSON.stringify({ signature: 'signed' }), signal],
      ['GET', path + '/' + requestId, undefined, signal],
    ]);
  });

  it.each(depositRoutes)('rejects %s with an unexpected request ID', async (_, send) => {
    const { client } = createClientWith({ requestId: 'another-request', outcome: 'confirmed' });
    await expect(send(client, requestId)).rejects.toMatchObject({ kind: 'response' });
  });

  it.each([
    ['a different pool', { input: { ...quote.input, poolId: 'other' } }, 'a different deposit quote'],
    ['a budget outside its limits', { baseAmount: '5' }, 'a deposit quote outside its limits'],
    ['a tolerance outside its limits', { minRatio: '0.1' }, 'a deposit quote outside its limits'],
    [
      'a price band outside its limits',
      { minRatio: '4.4775', maxRatio: '4.5225' },
      'a deposit quote outside its limits',
    ],
  ])('rejects a deposit quote with %s', async (_, change, message) => {
    const { client } = createClientWith({ ...quote, ...change });
    await expect(client.depositRequests.quoteDeposit(quote.input)).rejects.toMatchObject({
      kind: 'response',
      message: `The venue returned ${message}.`,
    });
  });

  it('reads one page at a time and encodes the search and cursor on demand', async () => {
    const first = { items: [depositRequest], nextCursor: requestId, pools: [] };
    const last = { items: [], nextCursor: null, pools: [] };
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, calls.length <= 2 ? first : last));
    await expect(client.depositRequests.listDepositRequests()).resolves.toEqual(first);
    expect(calls).toHaveLength(1);
    await expect(client.depositRequests.listDepositRequests({ search: 'BTC / USD & EUR' })).resolves.toEqual(first);
    await expect(
      client.depositRequests.listDepositRequests({ cursor: requestId, search: 'BTC / USD & EUR' }),
    ).resolves.toEqual(last);
    expect(calls.map(({ url }) => url)).toEqual([
      'https://venue.example.com/v1/deposit-requests',
      'https://venue.example.com/v1/deposit-requests?search=BTC+%2F+USD+%26+EUR',
      `https://venue.example.com/v1/deposit-requests?cursor=${requestId}&search=BTC+%2F+USD+%26+EUR`,
    ]);
    expect(calls.map(({ method, headers }) => [method, headers.authorization])).toEqual(
      Array.from({ length: 3 }, () => ['GET', 'Bearer token']),
    );
  });
});

describe('onboarding routes', () => {
  it('prepares the signed-in wallet user with an authenticated, bodyless POST', async () => {
    const user = { userId: 'trader-oidc-sub' };
    const { client, calls } = createClientWith(user);
    await expect(client.onboarding.ensureWalletUser()).resolves.toEqual(user);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://venue.example.com/v1/onboardings/mine/wallet-user',
      headers: { authorization: 'Bearer token' },
      body: undefined,
    });
    expect(calls[0]?.headers).not.toHaveProperty('content-type');
  });
  it('sends application and wallet registration requests through the trader routes', async () => {
    const key = { publicKey: 'wallet-key' };
    const signed = { preparationId: 'preparation-id', signature: 'wallet-signature' };
    const confirmation = { preparationId: 'preparation-id' };
    const challenge = { partyId: ' Alice:West::ns ' };
    let applied = false;
    const { client, calls } = createClientAnswering((call) => {
      if (call.method === 'POST') applied = true;
      return createJsonResponse(call.method === 'POST' ? 201 : 200, applied ? onboarding : null);
    });
    await expect(client.onboarding.loadOwnOnboarding()).resolves.toBeNull();
    await expect(client.onboarding.submitApplication(onboarding.application)).resolves.toEqual(onboarding);
    await expect(client.onboarding.loadOwnOnboarding()).resolves.toEqual(onboarding);
    await expect(client.onboarding.loadOnboarding(id)).resolves.toEqual(onboarding);
    await expect(client.onboarding.prepareParty(id, key)).resolves.toEqual(onboarding);
    await expect(client.onboarding.submitParty(id, signed)).resolves.toEqual(onboarding);
    await client.onboarding.challengeParty(id, challenge);
    await client.onboarding.confirmPartyChallenge(id, confirmation);
    await client.onboarding.discardPartyChallenge(id, confirmation);
    await client.onboarding.retryIssuance(id);
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://venue.example.com/v1/onboardings/mine', undefined],
      ['POST', 'https://venue.example.com/v1/onboardings', JSON.stringify(onboarding.application)],
      ['GET', 'https://venue.example.com/v1/onboardings/mine', undefined],
      ['GET', `https://venue.example.com/v1/onboardings/${encodedId}`, undefined],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/prepare`, JSON.stringify(key)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/submit`, JSON.stringify(signed)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/challenge`, JSON.stringify(challenge)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/confirm`, JSON.stringify(confirmation)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/discard`, JSON.stringify(confirmation)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/issue`, undefined],
    ]);
  });

  it('loads the operator review screen and submits its decision', async () => {
    const profile = { accountId: 'operator', displayName: 'Operator', role: 'OPERATOR', partyId: null };
    const pools: PoolSummary[] = [
      {
        poolId: 'pool-usdc-eurc',
        name: 'USDC/EURC',
        baseSymbol: 'USDC',
        quoteSymbol: 'EURC',
        baseAdmin: 'dvv',
        quoteAdmin: 'dvv',
        baseDecimals: 6,
        quoteDecimals: 6,
        hasPoolAccess: true,
        spotPrice: '1',
        lpSymbol: 'lp:pool-usdc-eurc',
        lpAdmin: 'dvv',
        reserves: { baseReserve: '1000', quoteReserve: '1000', lpTokenSupply: '1000', lockedSupply: '1000' },
        paused: false,
      },
    ];
    const reviewed: Onboarding = {
      ...onboarding,
      status: 'REJECTED',
      review: {
        decision: 'REJECTED',
        approvedPoolIds: [],
        partyHint: null,
        reviewedBy: profile.accountId,
        reviewedAt: onboarding.createdAt,
      },
    };
    const replies = [profile, pools, [onboarding], reviewed];
    let index = 0;
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, replies[index++]));
    await expect(client.loadProfile()).resolves.toEqual(profile);
    await expect(client.pools.listPools()).resolves.toEqual(pools);
    await expect(client.admin.listOnboardings()).resolves.toEqual([onboarding]);
    await expect(client.admin.reviewOnboarding(id, review)).resolves.toEqual(reviewed);
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://venue.example.com/v1/me', undefined],
      ['GET', 'https://venue.example.com/v1/pools', undefined],
      ['GET', 'https://venue.example.com/v1/admin/onboardings', undefined],
      ['POST', `https://venue.example.com/v1/admin/onboardings/${encodedId}/review`, JSON.stringify(review)],
    ]);
  });

  it.each([
    ['pauses', 'pausePool', 'pause', true],
    ['resumes', 'resumePool', 'resume', false],
  ] as const)('%s a pool through its admin route', async (_label, change, action, paused) => {
    const { client, calls } = createClientWith({ poolId: 'pool-1', paused });
    await expect(client.admin[change]('pool-1')).resolves.toEqual({ poolId: 'pool-1', paused });
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['POST', `https://venue.example.com/v1/admin/pools/${action}`, JSON.stringify({ poolId: 'pool-1' })],
    ]);
  });

  it('rejects null on every non-nullable route, including submissions and reviews', async () => {
    const { client } = createClientWith(null);
    await Promise.all(
      [
        client.loadProfile(),
        client.pools.listPools(),
        client.onboarding.loadOnboarding(id),
        client.admin.listOnboardings(),
        client.onboarding.submitApplication(onboarding.application),
        client.admin.reviewOnboarding(id, review),
      ].map((request) => expect(request).rejects.toMatchObject({ kind: 'response' })),
    );
  });

  it.each([
    ['an empty success', () => new Response(''), 'response'],
    ['a missing record', () => createJsonResponse(404, null), 'http'],
  ] as const)('keeps %s distinct from a null application', async (_name, reply, kind) => {
    const { client } = createClientAnswering(reply);
    await expect(client.onboarding.loadOwnOnboarding()).rejects.toMatchObject({ kind });
  });

  it.each(['.', '..'])('rejects a dot identifier %s on either route before sending', async (id) => {
    const { client, calls } = createClientWith(onboarding);
    await expect(client.onboarding.loadOnboarding(id)).rejects.toThrow(TypeError);
    await expect(client.admin.reviewOnboarding(id, review)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe('identifiers in paths', () => {
  const key = { publicKey: 'wallet-key' };
  const signed = { preparationId: 'preparation-id' };

  type Client = ReturnType<typeof createClientAnswering>['client'];
  const identifiedRoutes: [string, (client: Client, id: string) => Promise<unknown>][] = [
    ['loadOnboarding', (client, id) => client.onboarding.loadOnboarding(id)],
    ['prepareParty', (client, id) => client.onboarding.prepareParty(id, key)],
    ['submitParty', (client, id) => client.onboarding.submitParty(id, signed)],
    ['challengeParty', (client, id) => client.onboarding.challengeParty(id, { partyId: 'a::n' })],
    ['confirmPartyChallenge', (client, id) => client.onboarding.confirmPartyChallenge(id, signed)],
    ['discardPartyChallenge', (client, id) => client.onboarding.discardPartyChallenge(id, signed)],
    ['retryIssuance', (client, id) => client.onboarding.retryIssuance(id)],
    ...depositRoutes,
    ['reviewOnboarding', (client, id) => client.admin.reviewOnboarding(id, review)],
  ];

  it.each(['.', '..'].flatMap((dots) => identifiedRoutes.map(([route, send]) => [dots, route, send] as const)))(
    'rejects %j as a promise in %s',
    async (dots, _route, send) => {
      const loadAccessToken = vi.fn(() => 'token');
      const { client, calls } = createClientAnswering(() => createJsonResponse(200, onboarding), { loadAccessToken });
      let pending: Promise<unknown> | undefined;
      // The failure arrives through the promise, never as a synchronous throw.
      expect(() => (pending = send(client, dots))).not.toThrow();
      await expect(pending).rejects.toThrow(TypeError);
      expect(loadAccessToken).not.toHaveBeenCalled();
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    ['a slash', 'a/b', 'a%2Fb'],
    ['a space', 'a b', 'a%20b'],
    ['a percent sign', '100%', '100%25'],
    ['three dots', '...', '...'],
    ['unicode', 'ñ', '%C3%B1'],
    ['an empty identifier', '', ''],
  ])('encodes %s so it cannot change the route', async (_name, raw, encoded) => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, onboarding));
    await client.onboarding.loadOnboarding(raw);
    await client.onboarding.prepareParty(raw, key);
    await client.onboarding.submitParty(raw, signed);
    await client.admin.reviewOnboarding(raw, review);
    expect(calls.map((call) => call.url)).toEqual([
      `https://venue.example.com/v1/onboardings/${encoded}`,
      `https://venue.example.com/v1/onboardings/${encoded}/party/prepare`,
      `https://venue.example.com/v1/onboardings/${encoded}/party/submit`,
      `https://venue.example.com/v1/admin/onboardings/${encoded}/review`,
    ]);
  });

  it('retries a saved signature by sending the preparation alone', async () => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, onboarding));
    await client.onboarding.submitParty(onboarding.id, signed);
    expect(calls[0]?.body).toBe(JSON.stringify(signed));
  });

  it('passes the abort signal of every operation to fetch', async () => {
    const { signal } = new AbortController();
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, onboarding));
    await client.loadProfile({ signal });
    await client.pools.listPools({ signal });
    await client.admin.listOnboardings({ signal });
    await client.onboarding.loadOwnOnboarding({ signal });
    await client.onboarding.loadOnboarding(onboarding.id, { signal });
    await client.onboarding.submitApplication(onboarding.application, { signal });
    await client.onboarding.prepareParty(onboarding.id, key, { signal });
    await client.onboarding.submitParty(onboarding.id, signed, { signal });
    await client.onboarding.challengeParty(onboarding.id, { partyId: 'a::n' }, { signal });
    await client.onboarding.confirmPartyChallenge(onboarding.id, signed, { signal });
    await client.onboarding.discardPartyChallenge(onboarding.id, signed, { signal });
    await client.onboarding.retryIssuance(onboarding.id, { signal });
    await client.onboarding.ensureWalletUser({ signal });
    await client.admin.reviewOnboarding(onboarding.id, review, { signal });
    await client.depositRequests.listDepositRequests({ signal });
    expect(calls).toHaveLength(15);
    expect(calls.every((call) => call.signal === signal)).toBe(true);
  });
});
