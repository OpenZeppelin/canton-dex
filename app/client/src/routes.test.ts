import { describe, expect, it, vi } from 'vitest';
import type { DepositRequest, Onboarding, PoolSummary, ReviewDecision } from '@canton-dex/shared';
import { clientAnswering, clientWith, jsonResponse } from './test-support.js';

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
const amounts = { poolId: 'bitcoin-pool', baseAmount: '0.0000000001', quoteAmount: '9007199254740993.1245' };

it('returns every reported pool and its access status from the authenticated catalogue', async () => {
  const pools: PoolSummary[] = [
    {
      poolId: 'bitcoin-pool',
      name: 'dCBTC/cUSDC',
      baseSymbol: 'dCBTC',
      quoteSymbol: 'cUSDC',
      hasPoolAccess: true,
      spotPrice: '1.125',
    },
    {
      poolId: 'gold-pool',
      name: 'deXAU/cUSDC',
      baseSymbol: 'deXAU',
      quoteSymbol: 'cUSDC',
      hasPoolAccess: false,
      spotPrice: null,
    },
  ];
  const { client, calls } = clientWith(pools);
  await expect(client.pools.list()).resolves.toEqual(pools);
  expect(calls).toMatchObject([
    {
      method: 'GET',
      url: 'https://venue.example.com/v1/pools',
      headers: { authorization: 'Bearer token' },
      body: undefined,
    },
  ]);
});

describe('deposit requests', () => {
  const depositRequest: DepositRequest = {
    ...amounts,
    requestId,
    traderAccountId: 'trader',
    createdAt: onboarding.createdAt,
  };

  it('keeps the ID and amounts unchanged when the caller retries after losing the response', async () => {
    const { client, calls } = clientAnswering(() => {
      if (calls.length === 1) throw new Error('Connection closed');
      return jsonResponse(200, depositRequest);
    });
    await expect(client.depositRequests.record(requestId, amounts)).rejects.toMatchObject({ kind: 'network' });
    expect(calls).toHaveLength(1);
    await expect(client.depositRequests.record(requestId, amounts)).resolves.toEqual(depositRequest);
    const request = {
      method: 'PUT',
      url: `https://venue.example.com/v1/deposit-requests/${requestId}`,
      headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
      body: JSON.stringify(amounts),
    };
    expect(calls).toMatchObject([request, request]);
  });

  it('reads one page at a time and encodes the search and cursor on demand', async () => {
    const first = { items: [depositRequest], nextCursor: requestId, pools: [] };
    const last = { items: [], nextCursor: null, pools: [] };
    const { client, calls } = clientAnswering(() => jsonResponse(200, calls.length <= 2 ? first : last));
    await expect(client.depositRequests.list()).resolves.toEqual(first);
    expect(calls).toHaveLength(1);
    await expect(client.depositRequests.list({ search: 'BTC / USD & EUR' })).resolves.toEqual(first);
    await expect(client.depositRequests.list({ cursor: requestId, search: 'BTC / USD & EUR' })).resolves.toEqual(last);
    expect(calls.map(({ url }) => url)).toEqual([
      'https://venue.example.com/v1/deposit-requests',
      'https://venue.example.com/v1/deposit-requests?search=BTC+%2F+USD+%26+EUR',
      `https://venue.example.com/v1/deposit-requests?cursor=${requestId}&search=BTC+%2F+USD+%26+EUR`,
    ]);
    for (const call of calls) expect(call).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer token' } });
  });
});

describe('onboarding routes', () => {
  it('prepares the signed-in wallet user with an authenticated, bodyless POST', async () => {
    const user = { userId: 'trader-oidc-sub' };
    const { client, calls } = clientWith(user);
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
    const { client, calls } = clientAnswering((call) => {
      if (call.method === 'POST') applied = true;
      return jsonResponse(call.method === 'POST' ? 201 : 200, applied ? onboarding : null);
    });
    await expect(client.onboarding.mine()).resolves.toBeNull();
    await expect(client.onboarding.submitApplication(onboarding.application)).resolves.toEqual(onboarding);
    await expect(client.onboarding.mine()).resolves.toEqual(onboarding);
    await expect(client.onboarding.get(id)).resolves.toEqual(onboarding);
    await expect(client.onboarding.prepareParty(id, key)).resolves.toEqual(onboarding);
    await expect(client.onboarding.confirmParty(id, signed)).resolves.toEqual(onboarding);
    await client.onboarding.challengeParty(id, challenge);
    await client.onboarding.confirmPartyProof(id, confirmation);
    await client.onboarding.discardPartyChallenge(id, confirmation);
    await client.onboarding.issue(id);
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
        hasPoolAccess: true,
        spotPrice: '1',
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
    const { client, calls } = clientAnswering(() => jsonResponse(200, replies[index++]));
    await expect(client.me()).resolves.toEqual(profile);
    await expect(client.pools.list()).resolves.toEqual(pools);
    await expect(client.admin.listOnboardings()).resolves.toEqual([onboarding]);
    await expect(client.admin.reviewOnboarding(id, review)).resolves.toEqual(reviewed);
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://venue.example.com/v1/me', undefined],
      ['GET', 'https://venue.example.com/v1/pools', undefined],
      ['GET', 'https://venue.example.com/v1/admin/onboardings', undefined],
      ['POST', `https://venue.example.com/v1/admin/onboardings/${encodedId}/review`, JSON.stringify(review)],
    ]);
  });

  it('rejects null on every non-nullable route, including submissions and reviews', async () => {
    const { client } = clientWith(null);
    await Promise.all(
      [
        client.me(),
        client.pools.list(),
        client.onboarding.get(id),
        client.admin.listOnboardings(),
        client.onboarding.submitApplication(onboarding.application),
        client.admin.reviewOnboarding(id, review),
      ].map((request) => expect(request).rejects.toMatchObject({ kind: 'response' })),
    );
  });

  it.each([
    ['an empty success', () => new Response(''), 'response'],
    ['a missing record', () => jsonResponse(404, null), 'http'],
  ] as const)('keeps %s distinct from a null application', async (_name, reply, kind) => {
    const { client } = clientAnswering(reply);
    await expect(client.onboarding.mine()).rejects.toMatchObject({ kind });
  });

  it.each(['.', '..'])('rejects a dot identifier %s on either route before sending', async (id) => {
    const { client, calls } = clientWith(onboarding);
    await expect(client.onboarding.get(id)).rejects.toThrow(TypeError);
    await expect(client.admin.reviewOnboarding(id, review)).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });
});

describe('identifiers in paths', () => {
  const key = { publicKey: 'wallet-key' };
  const signed = { preparationId: 'preparation-id' };

  it.each(['.', '..'])('rejects %j as a promise on every route that takes an identifier', async (dots) => {
    const getAccessToken = vi.fn(() => 'token');
    const { client, calls } = clientAnswering(() => jsonResponse(200, onboarding), { getAccessToken });
    const requests = [
      () => client.onboarding.get(dots),
      () => client.onboarding.prepareParty(dots, key),
      () => client.onboarding.confirmParty(dots, signed),
      () => client.onboarding.challengeParty(dots, { partyId: 'a::n' }),
      () => client.onboarding.confirmPartyProof(dots, signed),
      () => client.onboarding.discardPartyChallenge(dots, signed),
      () => client.onboarding.issue(dots),
      () => client.admin.reviewOnboarding(dots, review),
      () => client.depositRequests.record(dots, amounts),
    ];
    for (const request of requests) {
      let pending: Promise<unknown> | undefined;
      // The failure arrives through the promise, never as a synchronous throw.
      expect(() => (pending = request())).not.toThrow();
      await expect(pending).rejects.toThrow(TypeError);
    }
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a slash', 'a/b', 'a%2Fb'],
    ['a space', 'a b', 'a%20b'],
    ['a percent sign', '100%', '100%25'],
    ['three dots', '...', '...'],
    ['unicode', 'ñ', '%C3%B1'],
    ['an empty identifier', '', ''],
  ])('encodes %s so it cannot change the route', async (_name, raw, encoded) => {
    const { client, calls } = clientAnswering(() => jsonResponse(200, onboarding));
    await client.onboarding.get(raw);
    await client.onboarding.prepareParty(raw, key);
    await client.onboarding.confirmParty(raw, signed);
    await client.admin.reviewOnboarding(raw, review);
    expect(calls.map((call) => call.url)).toEqual([
      `https://venue.example.com/v1/onboardings/${encoded}`,
      `https://venue.example.com/v1/onboardings/${encoded}/party/prepare`,
      `https://venue.example.com/v1/onboardings/${encoded}/party/submit`,
      `https://venue.example.com/v1/admin/onboardings/${encoded}/review`,
    ]);
  });

  it('retries a saved signature by sending the preparation alone', async () => {
    const { client, calls } = clientAnswering(() => jsonResponse(200, onboarding));
    await client.onboarding.confirmParty(onboarding.id, signed);
    expect(calls[0]?.body).toBe(JSON.stringify(signed));
  });

  it('passes the abort signal of every operation to fetch', async () => {
    const { signal } = new AbortController();
    const { client, calls } = clientAnswering(() => jsonResponse(200, onboarding));
    await client.me({ signal });
    await client.pools.list({ signal });
    await client.admin.listOnboardings({ signal });
    await client.onboarding.mine({ signal });
    await client.onboarding.get(onboarding.id, { signal });
    await client.onboarding.submitApplication(onboarding.application, { signal });
    await client.onboarding.prepareParty(onboarding.id, key, { signal });
    await client.onboarding.confirmParty(onboarding.id, signed, { signal });
    await client.onboarding.challengeParty(onboarding.id, { partyId: 'a::n' }, { signal });
    await client.onboarding.confirmPartyProof(onboarding.id, signed, { signal });
    await client.onboarding.discardPartyChallenge(onboarding.id, signed, { signal });
    await client.onboarding.issue(onboarding.id, { signal });
    await client.onboarding.ensureWalletUser({ signal });
    await client.admin.reviewOnboarding(onboarding.id, review, { signal });
    await client.depositRequests.record(requestId, amounts, { signal });
    await client.depositRequests.list({ signal });
    expect(calls).toHaveLength(16);
    expect(calls.every((call) => call.signal === signal)).toBe(true);
  });
});
