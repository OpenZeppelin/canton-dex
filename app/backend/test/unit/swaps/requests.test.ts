import { randomUUID } from 'node:crypto';
import type { SwapAuthorization, SwapRequestPage } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as liquidity from '../../../src/liquidity-requests/workflow.js';
import { insertSwapDispatch } from '../../../src/swaps/store.js';
import { depositPoolId as poolId } from '../../deposit-fixture.js';
import {
  createSwapIntent,
  createSwapRequestRow,
  createSwapTerms,
  mockSwapVenue,
  pauseSwapPool,
  swapHistoryForTest,
} from '../../swap-fixture.js';
import { createDelegated, hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const requestId = randomUUID();
const authorization = `/v1/swaps/authorization?poolId=${poolId}`;
const requests = '/v1/swap-requests';
const dispatch = `${requests}/${requestId}/dispatch`;
const grantCid = 'access';
const settlementDeadline = new Date(Date.now() + 300_000).toISOString();

describe.skipIf(!hasDatabase)('swap authorization and activity', () => {
  const app = useOnboardingApp();

  it.each<[string, string, object?]>([
    ['a NUL in a contract ID', requests + '/mine?cursor=a%00b'],
    ['an amount in authorization', authorization + '&amountIn=1'],
    ['a minimum in dispatch', dispatch, { poolId, grantCid, settlementDeadline, minOut: '2' }],
  ])('rejects %s at the HTTP boundary', async (label, url, body) => {
    const response = await app.request(toSubject('swap', label), body ? 'PUT' : 'GET', url, body);
    expect(response.statusCode).toBe(400);
  });

  it('refuses new swap quotes, authorizations and CIP-0103 dispatches while paused', async () => {
    const subject = 'swap-paused';
    const partyId = 'paused-trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId, synchronizerId: 'sync' });
    const { scan } = mockSwapVenue(partyId);
    await pauseSwapPool(app.db);
    const responses = [
      await app.request(subject, 'GET', `/v1/swaps/snapshot?poolId=${poolId}`),
      await app.request(subject, 'GET', authorization),
      await app.request(subject, 'PUT', dispatch, { poolId, grantCid, settlementDeadline }),
    ];
    expect(responses.map((response) => response.statusCode)).toEqual([409, 409, 409]);
    expect(scan).not.toHaveBeenCalled();
  });

  it('uses only the two token factories and reserves a valid CIP-0103 dispatch once', async () => {
    const subject = 'swap-dispatch';
    const partyId = 'trader::participant';
    vi.spyOn(liquidity, 'requireSigningParty').mockResolvedValue({ wallet: 'cip103', partyId, synchronizerId: 'sync' });
    const { config, scan } = mockSwapVenue(partyId);
    const factory = (allocationFactory: string) => ({ allocationFactory });
    config.value.factories = { base: factory('a'), quote: factory('b'), lp: factory('unused') };
    const auth = (await app.request(subject, 'GET', authorization)).json<SwapAuthorization>();
    expect(auth.command.disclosedContracts.map((c) => c.contractId)).toEqual([grantCid, poolId, 'config', 'a', 'b']);
    const claim = (changes = {}) =>
      app.request(subject, 'PUT', dispatch, { poolId, grantCid, settlementDeadline, ...changes });
    scan
      .mockRejectedValueOnce(new Error('History unavailable'))
      .mockResolvedValue({ ...swapHistoryForTest, endOffset: 7 });
    expect((await claim()).statusCode).toBe(503);
    expect((await claim({ grantCid: 'old' })).statusCode).toBe(409);
    expect((await claim({ settlementDeadline: new Date().toISOString() })).statusCode).toBe(409);
    const results = await Promise.all([claim(), claim()]);
    expect(results.map(({ statusCode }) => statusCode).toSorted()).toEqual([200, 409]);
    const saved = await app.db
      .selectFrom('swap_dispatches')
      .select('begin_offset')
      .where('request_id', '=', requestId)
      .executeTakeFirstOrThrow();
    expect(saved.begin_offset).toBe('7');
    await app.restart();
    expect((await claim()).statusCode).toBe(409);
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
    const waiting = record('waiting-swap');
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
          swap_input_allocation: settled.input_allocation,
          result: JSON.stringify(payout),
        },
        {
          ...attempt,
          command_id: cancelId,
          swap_input_allocation: returned.input_allocation,
          result: JSON.stringify({ outcome: 'returned', updateId: 'cancel' }),
        },
      ])
      .execute();
    await app.db
      .insertInto('swap_requests')
      .values([
        { ...settled, ledger_offset: '3', settlement_id: fillId },
        { ...returned, ledger_offset: '2', settlement_id: cancelId, cancel_reason: 'Deadline' },
        waiting,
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
      { inputAllocation: settled.input_allocation, settlement: payout, inputReturned: false, outputReleased: false },
      {
        inputAllocation: returned.input_allocation,
        settlement: { outcome: 'returned' },
        inputReturned: true,
        outputReleased: true,
      },
      { inputAllocation: waiting.input_allocation, inputReturned: false, outputReleased: false },
    ]);
    expect(items[2]).not.toHaveProperty('settlement');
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
    const intent = createSwapIntent(partyId, { ...terms, requestId: terms.requestId.toUpperCase() });
    expect(await insertSwapDispatch(app.db, intent)).toBe(false);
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
