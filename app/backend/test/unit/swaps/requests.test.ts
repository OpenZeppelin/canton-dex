import { randomUUID } from 'node:crypto';
import type { SwapAuthorization, SwapRequestPage } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as onboarding from '../../../src/onboarding/workflow.js';
import { depositPoolId as poolId } from '../../deposit-fixture.js';
import { createLaterDeadline, createPastDeadline } from '../../settlement-fixture.js';
import { createSwapRequestRow, createSwapTerms, mockSwapVenue, pauseSwapPool } from '../../swap-fixture.js';
import { createDelegated, hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const requestId = randomUUID();
const authorization = `/v1/swaps/authorization?poolId=${poolId}`;
const requests = '/v1/swap-requests';
const grantCid = 'access';

describe.skipIf(!hasDatabase)('swap authorization and activity', () => {
  const app = useOnboardingApp();

  it.each<[string, string, object?]>([
    ['a NUL in a contract ID', requests + '/mine?cursor=a%00b'],
    ['an amount in authorization', authorization + '&amountIn=1'],
    ['an amount in a status check', `${requests}/${requestId}/status?grantCid=${grantCid}&amountIn=1`],
  ])('rejects %s at the HTTP boundary', async (label, url, body) => {
    const response = await app.request(toSubject('swap', label), body ? 'PUT' : 'GET', url, body);
    expect(response.statusCode).toBe(400);
  });

  it('refuses new swap quotes and authorizations while paused', async () => {
    const subject = 'swap-paused';
    const partyId = 'paused-trader::participant';
    vi.spyOn(onboarding, 'requireVerifiedParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { scan } = mockSwapVenue(partyId);
    await pauseSwapPool(app.db);
    const responses = [
      await app.request(subject, 'GET', `/v1/swaps/snapshot?poolId=${poolId}`),
      await app.request(subject, 'GET', authorization),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([409, 409]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('discloses only the two token factories to a CIP-0103 wallet', async () => {
    const partyId = 'trader::participant';
    vi.spyOn(onboarding, 'requireVerifiedParty').mockResolvedValue({ wallet: 'cip103', partyId });
    const { config } = mockSwapVenue(partyId);
    const factory = (allocationFactory: string) => ({ allocationFactory });
    config.value.factories = { base: factory('a'), quote: factory('b'), lp: factory('unused') };
    const auth = (await app.request('swap-factories', 'GET', authorization)).json<SwapAuthorization>();
    expect(auth.command.disclosedContracts.map((c) => c.contractId)).toEqual([grantCid, poolId, 'config', 'a', 'b']);
  });

  it('asks for a verified party before listing the trader’s swaps', async () => {
    const response = await app.request('swap-without-party', 'GET', requests + '/mine');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'PARTY_REQUIRED' });
  });

  it('paginates committed pairs in ledger order when several share a transaction and request ID', async () => {
    const { partyId } = await app.registerSigner('swap-page');
    const row = createSwapRequestRow(createSwapTerms(), partyId);
    const pairs = Array.from({ length: 27 }, (_, node_id) => ({
      ...row,
      node_id,
      trader_party: node_id === 26 ? 'other' : partyId,
      input_allocation: `page-input-${String(node_id)}`,
      output_allocation: `page-output-${String(node_id)}`,
    }));
    await app.db.insertInto('swap_requests').values(pairs).execute();
    const mine = (query = '') => app.request('swap-page', 'GET', requests + '/mine' + query);
    expect((await mine('?cursor=page-input-26')).statusCode).toBe(400);
    const first = (await mine()).json<SwapRequestPage>();
    expect(first.items).toHaveLength(25);
    expect(first.nextCursor).toBe('page-input-1');
    const second = (await mine('?cursor=page-input-1')).json<SwapRequestPage>();
    expect(second).toMatchObject({ items: [{ inputAllocation: 'page-input-0' }], nextCursor: null });
  });

  it('lists the recorded payout and marks both cancelled allocations released', async () => {
    const trader = 'swap-settlement-projection';
    const { partyId } = await app.registerSigner(trader);
    const poolId = 'swap-settlement-pool';
    const terms = createSwapTerms({ requestId: trader });
    const record = (updateId: string) => ({ ...createSwapRequestRow(terms, partyId, updateId), pool_id: poolId });
    const settled = record('paid-swap');
    const returned = record('returned-swap');
    const deferred = record('deferred-swap');
    const waiting = record('waiting-swap');
    const givenUp = record('given-up-swap');
    const fillId = randomUUID();
    const cancelId = randomUUID();
    const payout = { outcome: 'settled', amountOut: '4.37', receiptCid: 'receipt', stateCid: 'next', updateId: 'fill' };
    const attempt = { kind: 'swap' as const, pool_id: poolId, operator_party: 'operator', begin_offset: '1' };
    await app.db
      .insertInto('settlements')
      .values([
        {
          ...attempt,
          command_id: fillId,
          result: JSON.stringify({ outcome: 'committed', requestResults: { [settled.input_allocation]: payout } }),
        },
        {
          ...attempt,
          command_id: cancelId,
          result: JSON.stringify({
            outcome: 'committed',
            requestResults: { [returned.input_allocation]: { outcome: 'returned', updateId: 'cancel' } },
          }),
        },
      ])
      .execute();
    await app.db
      .insertInto('swap_requests')
      .values([
        { ...deferred, ledger_offset: '4', deferral_reason: 'BelowMinOut', deferred_until: createLaterDeadline() },
        { ...settled, ledger_offset: '3', settlement_id: fillId },
        { ...returned, ledger_offset: '2', settlement_id: cancelId, cancel_reason: 'Deadline' },
        { ...waiting, deferral_reason: 'BelowMinOut', deferred_until: createPastDeadline() },
        {
          ...givenUp,
          ledger_offset: '5',
          deferral_reason: 'OutOfRange',
          deferred_until: createPastDeadline(),
          cancel_reason: 'Limit',
        },
      ])
      .execute();

    const path = '/v1/swap-requests';
    app.loadOperatorPools.mockResolvedValueOnce(createDelegated([poolId]));
    const [own, operator] = await Promise.all([
      app.request(trader, 'GET', path + '/mine'),
      app.request('operator', 'GET', path),
    ]);
    expect([own.statusCode, operator.statusCode]).toEqual([200, 200]);
    const items = own.json<SwapRequestPage>().items;
    expect(operator.json<SwapRequestPage>().items).toEqual(items);
    expect(items).toMatchObject([
      { inputAllocation: givenUp.input_allocation, settlement: { outcome: 'returning' } },
      {
        inputAllocation: deferred.input_allocation,
        settlement: { outcome: 'deferred', reason: 'BelowMinOut' },
        inputReturned: false,
        outputReleased: false,
      },
      { inputAllocation: settled.input_allocation, settlement: payout, inputReturned: false, outputReleased: false },
      {
        inputAllocation: returned.input_allocation,
        settlement: { outcome: 'returned' },
        inputReturned: true,
        outputReleased: true,
      },
      { inputAllocation: waiting.input_allocation, inputReturned: false, outputReleased: false },
    ]);
    expect(items[4]).not.toHaveProperty('settlement');
    app.loadOperatorPools.mockResolvedValueOnce(createDelegated([poolId]));
    const unknown = await app.request('operator', 'GET', path + '?cursor=unknown-input');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ detail: 'Invalid request cursor', code: 'INVALID_REQUEST' });
  });

  it('returns both committed pairs with a repeated client ID and discloses only the remaining leg after losing access', async () => {
    const subject = 'swap-recovery';
    const { partyId, id } = await app.registerSigner(subject);
    await app.db.deleteFrom('onboardings').where('id', '=', id).execute();
    const terms = createSwapTerms();
    const pair = (name: string) => createSwapRequestRow(terms, partyId, name);
    const returned = { ...pair('second'), ledger_offset: '2', input_withdrawal_update_id: 'external' };
    await app.db
      .insertInto('swap_requests')
      .values([pair('first'), returned])
      .execute();
    const list = async (as: string, path: string) =>
      (await app.request(as, 'GET', requests + path)).json<SwapRequestPage>().items;
    const own = await list(subject, '/mine');
    expect(own).toMatchObject([
      { inputAllocation: 'second-input', inputReturned: true },
      { inputAllocation: 'first-input' },
    ]);
    const search = '?search=' + encodeURIComponent(partyId);
    expect(await list(subject, '/mine' + search)).toEqual([]);
    expect(await list('operator', search)).toEqual(own);
    const { lookup } = mockSwapVenue('no-active-grant');
    const leg = (side: string) =>
      app.request(subject, 'GET', requests + '/recovery?inputAllocation=second-input&leg=' + side);
    expect((await leg('input')).statusCode).toBe(409);
    expect((await leg('output')).json()).toMatchObject({ disclosedContract: { contractId: 'second-output' } });
    expect(lookup).toHaveBeenCalledOnce();
  });
});
