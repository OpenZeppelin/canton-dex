import type { Onboarding } from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import {
  APPROVE,
  createDelegated,
  hasDatabase,
  NOT_DELEGATED,
  REJECT,
  toSubject,
  useOnboardingApp,
} from './harness.js';

describe.skipIf(!hasDatabase)('operator reviews', () => {
  const t = useOnboardingApp();
  const { loadOperatorPools, request, review, apply } = t;

  const operatorPools = ['operator-pool'];

  it.each([
    ['approves a pool while the delegation covers none', APPROVE, []],
    ['approves no pool', { ...APPROVE, approvedPoolIds: [] }, operatorPools],
    ['approves a pool outside the delegation', { ...APPROVE, approvedPoolIds: ['unmanaged-pool'] }, operatorPools],
    ['suggests an invalid party name', { ...APPROVE, partyHint: 'invalid' }, operatorPools],
    ['rejects with approved pools', { ...REJECT, approvedPoolIds: ['operator-pool'] }, operatorPools],
  ])('answers 400 to a review that %s', async (decision, payload, delegated) => {
    const onboarding = await apply(toSubject('invalid-review', decision));
    loadOperatorPools.mockResolvedValueOnce(createDelegated(delegated));
    expect((await review('operator', onboarding.id, payload)).statusCode).toBe(400);
  });

  it('approves an eligible selection and answers a repeated review the same way', async () => {
    const onboarding = await apply('approval-trader');
    await expect(
      t.db
        .updateTable('onboardings')
        .set({ approved_pools: JSON.stringify(APPROVE.approvedPoolIds) })
        .where('id', '=', onboarding.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    const decision = { ...APPROVE, partyHint: 'dex_approved' };
    const approved = await review('operator', onboarding.id, decision);
    expect(approved.statusCode).toBe(200);
    expect(approved.json<Onboarding>().status).toBe('AWAITING_PARTY');
    expect((await review('operator', onboarding.id, decision)).json()).toEqual(approved.json());
  });

  it('prevents a trader promoted to operator from reviewing their own application', async () => {
    const onboarding = await apply('promoted-trader');
    await t.db.updateTable('accounts').set({ role: 'OPERATOR' }).where('id', '=', onboarding.accountId).execute();
    expect((await review('promoted-trader', onboarding.id, APPROVE)).statusCode).toBe(403);
    const row = await t.db
      .selectFrom('onboardings')
      .select('review_decision')
      .where('id', '=', onboarding.id)
      .executeTakeFirstOrThrow();
    expect(row.review_decision).toBeNull();
  });

  it('serializes competing reviews and keeps rejection after the server restarts', async () => {
    const onboarding = await apply('rejected-trader');
    loadOperatorPools.mockResolvedValueOnce(NOT_DELEGATED);
    expect((await request('operator', 'GET', '/v1/pools')).json()).toEqual([]);
    loadOperatorPools.mockResolvedValueOnce(NOT_DELEGATED);
    expect((await request('operator', 'GET', '/v1/admin/onboardings')).statusCode).toBe(403);
    loadOperatorPools.mockResolvedValueOnce(NOT_DELEGATED);
    expect((await review('operator', onboarding.id, REJECT)).statusCode).toBe(403);
    loadOperatorPools.mockResolvedValueOnce(createDelegated([]));
    const rejected = await review('operator', onboarding.id, REJECT);
    expect(rejected.statusCode).toBe(200);
    expect((await review('operator', onboarding.id, REJECT)).json()).toEqual(rejected.json());
    loadOperatorPools.mockResolvedValueOnce(NOT_DELEGATED);
    expect((await review('operator', onboarding.id, REJECT)).statusCode).toBe(403);
    expect((await review('operator', onboarding.id, APPROVE)).statusCode).toBe(409);
    const concurrent = await apply('concurrent-trader');
    const competing = await Promise.all([
      review('operator', concurrent.id, REJECT),
      review('operator', concurrent.id, APPROVE),
    ]);
    expect(competing.map((response) => response.statusCode).toSorted()).toEqual([200, 409]);
    await t.restart();
    const resumed = (await request('rejected-trader', 'GET', '/v1/onboardings/mine')).json<Onboarding>();
    expect(resumed.status).toBe('REJECTED');
    expect(resumed.party).toBeNull();
    expect(resumed.ledgerSteps).toEqual([]);
    expect(resumed.review?.approvedPoolIds).toEqual([]);
  });

  describe('request validation', () => {
    const approve = (changes: object = {}) => ({ ...APPROVE, partyHint: 'dex_valid', ...changes });

    it.each<[string, unknown]>([
      ['a missing decision', { approvedPoolIds: ['operator-pool'], partyHint: null }],
      ['an unknown decision', approve({ decision: 'MAYBE' })],
      ['a decision given by its position', approve({ decision: 0 })],
      ['missing pools', { decision: 'APPROVED', partyHint: null }],
      ['pools that are not a list', approve({ approvedPoolIds: 'operator-pool' })],
      ['an approval without pools', approve({ approvedPoolIds: [] })],
      [
        'twenty-one pools',
        approve({ approvedPoolIds: Array.from({ length: 21 }, (_, index) => `pool-${String(index)}`) }),
      ],
      ['a blank pool ID', approve({ approvedPoolIds: [' '] })],
      ['a numeric pool ID', approve({ approvedPoolIds: [7] })],
      ['a missing party hint', { decision: 'APPROVED', approvedPoolIds: ['operator-pool'] }],
      ['a hint without the dex_ prefix', approve({ partyHint: 'acme' })],
      ['a hint with capitals', approve({ partyHint: 'dex_Acme' })],
      ['a hint that is only the prefix', approve({ partyHint: 'dex_' })],
      ['a hint of 65 characters', approve({ partyHint: `dex_${'a'.repeat(61)}` })],
      ['a hint with a party separator', approve({ partyHint: 'dex_acme::1220' })],
      ['a rejection that names pools', { ...REJECT, approvedPoolIds: ['operator-pool'] }],
      ['a rejection with a party hint', { ...REJECT, partyHint: 'dex_valid' }],
      ['an unknown field', approve({ reviewedBy: 'someone-else' })],
    ])('rejects %s and saves no review', async (_case, body) => {
      const onboarding = await apply(
        `review-validation-${String(_case.length)}-${_case.slice(-12).replaceAll(' ', '-')}`,
      );
      const response = await review('operator', onboarding.id, body as object);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'INVALID_REQUEST' });
      const row = await t.db
        .selectFrom('onboardings')
        .select('review_decision')
        .where('id', '=', onboarding.id)
        .executeTakeFirstOrThrow();
      expect(row.review_decision).toBeNull();
    });

    it('accepts a hint of 64 characters and twenty pools', async () => {
      const pools = Array.from({ length: 20 }, (_, index) => `pool-${String(index).padStart(2, '0')}`);
      loadOperatorPools.mockResolvedValue(createDelegated(pools));
      const onboarding = await apply('review-limits-trader');
      const partyHint = `dex_${'a'.repeat(60)}`;
      const response = await review('operator', onboarding.id, {
        decision: 'APPROVED',
        approvedPoolIds: pools,
        partyHint,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json<Onboarding>().review).toMatchObject({ approvedPoolIds: pools, partyHint });
    });

    it('answers 400 to a malformed onboarding ID and 404 to an unknown one', async () => {
      expect((await review('operator', 'not-a-uuid', APPROVE)).statusCode).toBe(400);
      expect((await review('operator', '00000000-0000-4000-8000-000000000000', APPROVE)).statusCode).toBe(404);
    });
  });

  describe('decisions', () => {
    it('stores the approved pools once, sorted, and treats a reordered repeat as the same review', async () => {
      loadOperatorPools.mockResolvedValue(createDelegated(['b-pool', 'a-pool']));
      const onboarding = await apply('sorted-pools-trader');
      const decision = { decision: 'APPROVED', approvedPoolIds: ['b-pool', 'a-pool', 'b-pool'], partyHint: null };
      const approved = (await review('operator', onboarding.id, decision)).json<Onboarding>();
      expect(approved.review).toEqual({
        decision: 'APPROVED',
        approvedPoolIds: ['a-pool', 'b-pool'],
        partyHint: null,
        reviewedBy: (await request('operator', 'GET', '/v1/me')).json<{ accountId: string }>().accountId,
        reviewedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/) as string,
      });
      const repeated = await review('operator', onboarding.id, { ...decision, approvedPoolIds: ['a-pool', 'b-pool'] });
      expect(repeated.json()).toEqual(approved);
    });

    it.each([
      ['other pools', { approvedPoolIds: ['other-pool'] }],
      ['another party hint', { partyHint: 'dex_other' }],
      ['a rejection', REJECT],
    ])('refuses a repeat with %s once a review is saved', async (_case, changes) => {
      loadOperatorPools.mockResolvedValue(createDelegated(['operator-pool', 'other-pool']));
      const onboarding = await apply(`changed-review-${_case.replaceAll(' ', '-')}`);
      const first = { ...APPROVE, partyHint: 'dex_first' };
      expect((await review('operator', onboarding.id, first)).statusCode).toBe(200);
      const changed = await review('operator', onboarding.id, { ...first, ...changes });
      expect(changed.statusCode).toBe(409);
      expect(changed.json()).toMatchObject({ detail: 'This request already has a different review' });
    });

    it('refuses a second operator once the first has reviewed', async () => {
      const onboarding = await apply('two-operators-trader');
      expect((await review('operator', onboarding.id, APPROVE)).statusCode).toBe(200);
      await request('second-operator', 'GET', '/v1/me');
      await t.db.updateTable('accounts').set({ role: 'OPERATOR' }).where('subject', '=', 'second-operator').execute();
      expect((await review('second-operator', onboarding.id, APPROVE)).statusCode).toBe(409);
    });

    it('keeps a rejected trader out of party registration and out of a second application', async () => {
      const onboarding = await apply('rejected-flow-trader');
      const rejected = (await review('operator', onboarding.id, REJECT)).json<Onboarding>();
      expect(rejected).toMatchObject({ status: 'REJECTED', party: null, ledgerSteps: [] });
      expect(rejected.review).toMatchObject({ decision: 'REJECTED', approvedPoolIds: [], partyHint: null });
      const prepare = await request('rejected-flow-trader', 'POST', `/v1/onboardings/${onboarding.id}/party/prepare`, {
        publicKey: 'AAAA',
      });
      expect(prepare.statusCode).toBe(409);
      expect(prepare.json()).toMatchObject({ detail: 'The venue must approve this application first' });
      const walletUser = await request('rejected-flow-trader', 'POST', '/v1/onboardings/mine/wallet-user');
      expect(walletUser.statusCode).toBe(409);
      expect(walletUser.json()).toMatchObject({ detail: 'The venue must approve this application first' });
      expect(t.parties.enableUser).not.toHaveBeenCalled();
      expect((await request('rejected-flow-trader', 'POST', '/v1/onboardings', t.application)).statusCode).toBe(409);
    });

    it('does not issue anything when it approves a trader without a registered party', async () => {
      const onboarding = await apply('approval-only-trader');
      expect((await review('operator', onboarding.id, APPROVE)).json<Onboarding>().status).toBe('AWAITING_PARTY');
      expect(t.ledger.loadLedgerEnd).not.toHaveBeenCalled();
      expect(t.ledger.issue).not.toHaveBeenCalled();
    });
  });
});
