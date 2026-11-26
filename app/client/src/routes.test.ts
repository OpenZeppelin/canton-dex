import { describe, expect, it } from 'vitest';
import type { Onboarding, ReviewDecision } from '@canton-dex/shared';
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
  ledgerSteps: [],
  suggestedPartyHint: 'dex_acme',
};
const review: ReviewDecision = { decision: 'REJECTED', approvedPoolIds: [], partyHint: null };
const id = '../admin?x#y';
const encodedId = '..%2Fadmin%3Fx%23y';

describe('onboarding routes', () => {
  it('sends application and wallet registration requests through the trader routes', async () => {
    const key = { publicKey: 'wallet-key' };
    const signed = { preparationId: 'preparation-id', signature: 'wallet-signature' };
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
    expect(calls.map(({ method, url, body }) => [method, url, body])).toEqual([
      ['GET', 'https://venue.example.com/v1/onboardings/mine', undefined],
      ['POST', 'https://venue.example.com/v1/onboardings', JSON.stringify(onboarding.application)],
      ['GET', 'https://venue.example.com/v1/onboardings/mine', undefined],
      ['GET', `https://venue.example.com/v1/onboardings/${encodedId}`, undefined],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/prepare`, JSON.stringify(key)],
      ['POST', `https://venue.example.com/v1/onboardings/${encodedId}/party/submit`, JSON.stringify(signed)],
    ]);
  });

  it('loads the operator review screen and submits its decision', async () => {
    const profile = { accountId: 'operator', displayName: 'Operator', role: 'OPERATOR', partyId: null };
    const pools = [{ poolId: 'pool-usdc-eurc', name: 'USDC / EURC' }];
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
