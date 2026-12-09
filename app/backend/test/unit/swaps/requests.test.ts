import { randomUUID } from 'node:crypto';
import { type SwapAuthorization, type SwapRecovery, type SwapRequestPage, type SwapTerms } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch } from '../../../src/swaps/store.js';
import { depositPoolId, mockDepositVenue } from '../../deposit-fixture.js';
import { createFakeLedger } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { createSwapRequestRow } from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const authorization = `/v1/swaps/authorization?poolId=${depositPoolId}`;

describe.skipIf(!hasDatabase)('swap authorization and recovery', () => {
  const app = useOnboardingApp();

  it.each([
    ['trader cursor', 'trader', '/v1/swap-requests/mine?cursor=%00before'],
    ['operator cursor', 'operator', '/v1/swap-requests?cursor=after%00'],
    ['status grant', 'trader', `/v1/swap-requests/${randomUUID()}/status?grantCid=a%00b`],
    ['recovery allocation', 'trader', '/v1/swap-requests/recovery?leg=input&inputAllocation=a%00b'],
    ['authorization pool', 'trader', '/v1/swaps/authorization?poolId=a%00b'],
    ['blank pool', 'trader', '/v1/swaps/snapshot?poolId=%20%09'],
  ])('rejects an invalid %s at the HTTP boundary', async (label, role, path) => {
    const subject = role === 'operator' ? 'operator' : toSubject('swap-query', label);
    const result = await app.request(subject, 'GET', path);
    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it.each(['poolId', 'grantCid'])('rejects a NUL in dispatch %s', async (field) => {
    const body = {
      poolId: depositPoolId,
      grantCid: 'access',
      settlementDeadline: new Date().toISOString(),
      [field]: 'contract\u0000id',
    };
    const result = await app.request(
      toSubject('swap-dispatch', field),
      'PUT',
      `/v1/swap-requests/${randomUUID()}/dispatch`,
      body,
    );
    expect(result.statusCode).toBe(400);
    expect(result.json()).toMatchObject({ code: 'INVALID_REQUEST' });
  });

  it('rejects reviewed amounts sent to the CIP-0103 authorization routes', async () => {
    const dispatch = `/v1/swap-requests/${randomUUID()}/dispatch`;
    const body = { poolId: depositPoolId, grantCid: 'access', settlementDeadline: new Date().toISOString() };
    expect((await app.request('trader', 'GET', `${authorization}&amountIn=1`)).statusCode).toBe(400);
    expect((await app.request('trader', 'PUT', dispatch, { ...body, minOut: '2' })).statusCode).toBe(400);
  });

  it('discloses only the two token registries to a CIP-0103 wallet and checks the signing window before claiming', async () => {
    const subject = 'swap-authorize';
    const partyId = await app.linkTrader(subject, depositPoolId);
    const { config, lookup } = mockDepositVenue(partyId);
    config.value.factories = {
      base: { allocationFactory: 'a' },
      quote: { allocationFactory: 'b' },
      lp: { allocationFactory: 'unavailable-lp' },
    };
    const { api } = createFakeLedger({
      'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) => {
        if (body.contractId === 'unavailable-lp') throw new Error('Unexpected LP allocation factory lookup');
        return {
          created: {
            createdEvent: {
              contractId: body.contractId,
              templateId: 'registry:Rules:Rules',
              createdEventBlob: `${body.contractId}-blob`,
              createArgument: { config: { maxTTL: { microseconds: '600000000' } } },
            },
          },
        };
      },
    });
    lookup.mockImplementation(api.post);
    const auth = (await app.request(subject, 'GET', authorization)).json<SwapAuthorization>();
    expect(auth.wallet).toBe('cip103');
    expect(auth.instruments).toEqual({ base: { admin: 'issuer', id: 'A' }, quote: { admin: 'issuer', id: 'B' } });
    expect(auth.command.disclosedContracts.map((contract) => contract.contractId)).toEqual([
      'access',
      depositPoolId,
      'config',
      'a',
      'b',
    ]);
    const requestId = randomUUID();
    const dispatch = `/v1/swap-requests/${requestId}/dispatch`;
    const claim = (grantCid: string, remainingMs: number) =>
      app.request(subject, 'PUT', dispatch, {
        poolId: depositPoolId,
        grantCid,
        settlementDeadline: new Date(Date.now() + remainingMs).toISOString(),
      });
    const history = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(undefined);
    history.mockRejectedValueOnce(new Error('Ledger unavailable'));
    expect((await claim('access', 300000)).statusCode).toBe(503);
    expect((await claim('access', 1)).statusCode).toBe(409);
    expect((await claim('access', auth.maxDeadlineMs + 60000)).statusCode).toBe(409);
    expect((await claim('old-grant', 300000)).statusCode).toBe(409);
    expect((await claim('access', 300000)).json()).toEqual({ requestId });
    expect((await claim('access', 300000)).statusCode).toBe(409);
  });

  it('paginates committed pairs in ledger order when several share a transaction and request ID', async () => {
    const trader = 'swap-page';
    const { partyId } = await app.registerSigner(trader);
    const terms: SwapTerms = {
      requestId: 'same-review',
      direction: 'QuoteToBase',
      amountIn: '1',
      minOut: '2',
      settlementDeadline: '2020-01-02T00:00:00Z',
    };
    const sameTransaction = {
      ...createSwapRequestRow(terms, partyId, 'many-pairs'),
      pool_id: 'other-pool',
      grant_id: 'grant',
      created_at: '2020-01-01T00:00:00Z',
      ledger_offset: '10',
    };
    await app.db
      .insertInto('swap_requests')
      .values(
        Array.from({ length: 26 }, (_, node) => ({
          ...sameTransaction,
          node_id: node,
          input_allocation: `page-input-${String(node)}`,
          output_allocation: `page-output-${String(node)}`,
        })),
      )
      .execute();
    const path = '/v1/swap-requests/mine?search=same-review';
    const first = (await app.request(trader, 'GET', path)).json<SwapRequestPage>();
    expect(first.items).toHaveLength(25);
    expect(first.items[0]?.inputAllocation).toBe('page-input-25');
    expect(first.nextCursor).toBe('page-input-1');
    const second = (await app.request(trader, 'GET', `${path}&cursor=page-input-1`)).json<SwapRequestPage>();
    expect(second.items.map(({ inputAllocation }) => inputAllocation)).toEqual(['page-input-0']);
    expect(second.nextCursor).toBeNull();
  });

  it('returns both committed pairs with a repeated client ID and discloses only the remaining leg after losing access', async () => {
    const subject = 'swap-recovery';
    const { partyId, id } = await app.registerSigner(subject);
    const other = await app.registerSigner('swap-other-owner');
    await app.db
      .updateTable('onboardings')
      .set({
        review_decision: 'REJECTED',
        approved_pools: '[]',
        party_hint: null,
        issuance_command_id: null,
        issuance_begin_offset: null,
        ledger_steps: null,
      })
      .where('id', '=', id)
      .execute();
    const requestId = randomUUID();
    const recoveredInput = '00' + 'a1'.repeat(67);
    const terms = {
      requestId,
      direction: 'BaseToQuote' as const,
      amountIn: '3',
      minOut: '1',
      settlementDeadline: '2020-01-01T00:00:00.123456Z',
    };
    const row = {
      ...createSwapRequestRow(terms, partyId),
      grant_id: 'revoked',
      created_at: '2019-12-31T23:58:00Z',
      node_id: 1,
    };
    await app.db
      .insertInto('swap_requests')
      .values([
        {
          ...row,
          input_allocation: 'first-input',
          output_allocation: 'first-output',
          ledger_offset: '1',
          update_id: 'first',
        },
        {
          ...row,
          input_allocation: recoveredInput,
          output_allocation: 'second-output',
          ledger_offset: '2',
          update_id: 'second',
          input_withdrawal_update_id: 'external-withdraw',
        },
        {
          ...row,
          input_allocation: 'other-input',
          output_allocation: 'other-output',
          ledger_offset: '3',
          update_id: 'other',
          trader_party: other.partyId,
          pool_id: 'unrelated',
        },
      ])
      .execute();
    expect(
      await insertSwapDispatch(app.db, {
        partyId,
        grantCid: row.grant_id,
        requestId,
        settlementDeadline: terms.settlementDeadline,
        synchronizerId: 'sync',
      }),
    ).toBe(false);
    const ids = (page: SwapRequestPage) => page.items.map((item) => item.inputAllocation);
    expect((await app.requestAnonymously('GET', '/v1/swap-requests/mine')).statusCode).toBe(401);
    expect((await app.request(subject, 'GET', '/v1/swap-requests')).statusCode).toBe(403);
    const own = (await app.request(subject, 'GET', '/v1/swap-requests/mine')).json<SwapRequestPage>();
    expect(ids(own)).toEqual([recoveredInput, 'first-input']);
    expect(own.items[0]).toMatchObject({ inputReturned: true, outputReleased: false, terms });
    const byTrader = '?search=' + encodeURIComponent(partyId);
    expect(
      ids((await app.request(subject, 'GET', '/v1/swap-requests/mine' + byTrader)).json<SwapRequestPage>()),
    ).toEqual([]);
    expect(ids((await app.request('operator', 'GET', '/v1/swap-requests' + byTrader)).json<SwapRequestPage>())).toEqual(
      [recoveredInput, 'first-input'],
    );
    expect(
      ids((await app.request('operator', 'GET', '/v1/swap-requests?search=BASE')).json<SwapRequestPage>()),
    ).toEqual([recoveredInput, 'first-input']);
    expect((await app.request(subject, 'GET', '/v1/swap-requests/mine?cursor=other-input')).statusCode).toBe(400);
    vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(undefined);
    const { lookup } = mockDepositVenue('no-active-grant');
    lookup.mockResolvedValue({
      created: {
        createdEvent: {
          contractId: 'second-output',
          templateId: 'registry:Allocation:Allocation',
          createdEventBlob: 'allocation-blob',
        },
      },
    });
    const query = `/v1/swap-requests/recovery?inputAllocation=${recoveredInput}`;
    expect((await app.request(subject, 'GET', `${query}&leg=input`)).statusCode).toBe(409);
    const path = `${query}&leg=output`;
    expect((await app.request('swap-other-owner', 'GET', path)).statusCode).toBe(404);
    expect((await app.request('operator', 'GET', path)).statusCode).toBe(404);
    const recovery = (await app.request(subject, 'GET', path)).json<SwapRecovery>();
    expect(recovery).toEqual({
      inputAllocation: recoveredInput,
      leg: 'output',
      synchronizerId: 'sync',
      allocationInterfaceId: venueTemplates.allocation.id,
      disclosedContract: {
        contractId: 'second-output',
        templateId: 'registry:Allocation:Allocation',
        createdEventBlob: 'allocation-blob',
      },
    });
    expect(lookup).toHaveBeenCalledOnce();
    const futureDeadline = new Date(Date.now() + 300000).toISOString();
    await app.db
      .updateTable('swap_requests')
      .set({ terms: JSON.stringify({ ...terms, settlementDeadline: futureDeadline }) })
      .where('input_allocation', '=', recoveredInput)
      .execute();
    expect((await app.request(subject, 'GET', path)).statusCode).toBe(409);
  });
});
