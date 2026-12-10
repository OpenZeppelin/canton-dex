import { randomUUID } from 'node:crypto';
import type { OwnSwapRequestPage, SwapAuthorization, SwapRecovery, SwapRequestPage } from '@canton-dex/shared';
import { describe, expect, it, vi } from 'vitest';
import * as discovery from '../../../src/swaps/discovery.js';
import { insertSwapDispatch } from '../../../src/swaps/store.js';
import { depositPoolId, mockDepositVenue } from '../../deposit-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import {
  createSwapIntent,
  createSwapRequestRow,
  createSwapTerms,
  linkTrader,
  mockContractLookup,
  swapHistoryForTest,
} from '../../swap-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const requestId = randomUUID();
const authorization = `/v1/swaps/authorization?poolId=${depositPoolId}`;
const dispatch = `/v1/swap-requests/${requestId}/dispatch`;
const toDeadline = (remainingMs: number) => new Date(Date.now() + remainingMs).toISOString();
const dispatchBody = { poolId: depositPoolId, grantCid: 'access', settlementDeadline: toDeadline(0) };
const toInputs = ({ items }: SwapRequestPage) => items.map(({ inputAllocation }) => inputAllocation);

describe.skipIf(!hasDatabase)('swap authorization and recovery', () => {
  const app = useOnboardingApp();

  it.each<[string, string, string, object?]>([
    ['trader cursor', 'trader', '/v1/swap-requests/mine?cursor=%00before'],
    ['operator cursor', 'operator', '/v1/swap-requests?cursor=after%00'],
    ['status grant', 'trader', `/v1/swap-requests/${randomUUID()}/status?grantCid=a%00b`],
    ['recovery allocation', 'trader', '/v1/swap-requests/recovery?leg=input&inputAllocation=a%00b'],
    ['authorization pool', 'trader', '/v1/swaps/authorization?poolId=a%00b'],
    ['blank pool', 'trader', '/v1/swaps/snapshot?poolId=%20%09'],
    ['reviewed amount in an authorization', 'trader', `${authorization}&amountIn=1`],
    ['reviewed minimum in a dispatch', 'trader', dispatch, { ...dispatchBody, minOut: '2' }],
    ['dispatch pool', 'trader', dispatch, { ...dispatchBody, poolId: 'contract\u0000id' }],
    ['dispatch grant', 'trader', dispatch, { ...dispatchBody, grantCid: 'contract\u0000id' }],
  ])('rejects an invalid %s at the HTTP boundary', async (label, role, path, body) => {
    const subject = role === 'operator' ? 'operator' : toSubject('swap-query', label);
    const result = await app.request(subject, body ? 'PUT' : 'GET', path, body);
    expect([result.statusCode, result.json()]).toMatchObject([400, { code: 'INVALID_REQUEST' }]);
  });

  it('discloses only the two token registries to a CIP-0103 wallet and checks the signing window before claiming', async () => {
    const subject = 'swap-authorize';
    const { config, lookup } = mockDepositVenue(await linkTrader(app, subject, depositPoolId));
    const factory = (allocationFactory: string) => ({ allocationFactory });
    config.value.factories = { base: factory('a'), quote: factory('b'), lp: factory('unavailable-lp') };
    mockContractLookup(lookup, 'registry:Rules:Rules');
    const auth = (await app.request(subject, 'GET', authorization)).json<SwapAuthorization>();
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(auth.wallet).toBe('cip103');
    expect(auth.instruments).toEqual({ base: { admin: 'issuer', id: 'A' }, quote: { admin: 'issuer', id: 'B' } });
    const disclosed = auth.command.disclosedContracts.map(({ contractId }) => contractId);
    expect(disclosed).toEqual(['access', depositPoolId, 'config', 'a', 'b']);
    const claim = (remainingMs: number, grantCid = 'access') =>
      app.request(subject, 'PUT', dispatch, { ...dispatchBody, grantCid, settlementDeadline: toDeadline(remainingMs) });
    const history = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(swapHistoryForTest);
    history.mockRejectedValueOnce(new Error('Ledger unavailable'));
    expect((await claim(300000)).statusCode).toBe(503);
    expect((await claim(1)).statusCode).toBe(409);
    expect((await claim(auth.maxDeadlineMs + 60000)).statusCode).toBe(409);
    expect((await claim(300000, 'old-grant')).statusCode).toBe(409);
    expect((await claim(300000)).json()).toEqual({ requestId });
    expect((await claim(300000)).statusCode).toBe(409);
  });

  it('paginates committed pairs in ledger order when several share a transaction and request ID', async () => {
    const { partyId } = await app.registerSigner('swap-page');
    const terms = createSwapTerms({ requestId: 'same-review', direction: 'QuoteToBase' });
    const row = { ...createSwapRequestRow(terms, partyId, 'many-pairs'), pool_id: 'other-pool', grant_id: 'grant' };
    const sameTransaction = { ...row, created_at: '2020-01-01T00:00:00Z', ledger_offset: '10' };
    const pairs = Array.from({ length: 26 }, (_, node) => ({
      ...sameTransaction,
      node_id: node,
      input_allocation: `page-input-${String(node)}`,
      output_allocation: `page-output-${String(node)}`,
    }));
    await app.db.insertInto('swap_requests').values(pairs).execute();
    const path = '/v1/swap-requests/mine?search=same-review';
    const first = (await app.request('swap-page', 'GET', path)).json<SwapRequestPage>();
    expect(first.items).toHaveLength(25);
    expect(first.items[0]?.inputAllocation).toBe('page-input-25');
    expect(first.nextCursor).toBe('page-input-1');
    const second = (await app.request('swap-page', 'GET', `${path}&cursor=page-input-1`)).json<SwapRequestPage>();
    expect(second).toMatchObject({ items: [{ inputAllocation: 'page-input-0' }], nextCursor: null });
  });

  it('returns both committed pairs with a repeated client ID and discloses only the remaining leg after losing access', async () => {
    const subject = 'swap-recovery';
    const { partyId, id } = await app.registerSigner(subject);
    const other = await app.registerSigner('swap-other-owner');
    const unissued = { issuance_command_id: null, issuance_begin_offset: null, ledger_steps: null };
    const rejected = { review_decision: 'REJECTED', approved_pools: '[]', party_hint: null, ...unissued } as const;
    await app.db.updateTable('onboardings').set(rejected).where('id', '=', id).execute();
    const recoveredInput = '00' + 'a1'.repeat(67);
    const terms = createSwapTerms({ settlementDeadline: '2020-01-01T00:00:00.123456Z' });
    const row = { grant_id: 'revoked', created_at: '2019-12-31T23:58:00Z', node_id: 1 };
    const returned = { input_allocation: recoveredInput, input_withdrawal_update_id: 'external-withdraw' };
    const rows = [
      { ...createSwapRequestRow(terms, partyId, 'first'), ...row },
      { ...createSwapRequestRow(terms, partyId, 'second'), ...row, ...returned, ledger_offset: '2' },
      { ...createSwapRequestRow(terms, other.partyId, 'other'), ...row, ledger_offset: '3', pool_id: 'unrelated' },
    ];
    await app.db.insertInto('swap_requests').values(rows).execute();
    const intent = createSwapIntent(partyId, { grantCid: row.grant_id, requestId: terms.requestId });
    expect(await insertSwapDispatch(app.db, intent)).toBe(false);
    expect((await app.requestAnonymously('GET', '/v1/swap-requests/mine')).statusCode).toBe(401);
    expect((await app.request(subject, 'GET', '/v1/swap-requests')).statusCode).toBe(403);
    const own = (await app.request(subject, 'GET', '/v1/swap-requests/mine')).json<OwnSwapRequestPage>();
    expect(toInputs(own)).toEqual([recoveredInput, 'first-input']);
    expect(Number.isSafeInteger(own.reportedAtMs)).toBe(true);
    expect(own.items[0]).toMatchObject({ inputReturned: true, outputReleased: false, terms });
    const listInputs = async (as: string, url: string) =>
      toInputs((await app.request(as, 'GET', url)).json<SwapRequestPage>());
    const byTrader = '?search=' + encodeURIComponent(partyId);
    expect(await listInputs(subject, '/v1/swap-requests/mine' + byTrader)).toEqual([]);
    expect(await listInputs('operator', '/v1/swap-requests' + byTrader)).toEqual([recoveredInput, 'first-input']);
    expect(await listInputs('operator', '/v1/swap-requests?search=BASE')).toEqual([recoveredInput, 'first-input']);
    expect((await app.request(subject, 'GET', '/v1/swap-requests/mine?cursor=other-input')).statusCode).toBe(400);
    const history = vi.spyOn(discovery, 'reconcileSwapRequests').mockResolvedValue(swapHistoryForTest);
    const { lookup } = mockDepositVenue('no-active-grant');
    const templateId = 'registry:Allocation:Allocation';
    mockContractLookup(lookup, templateId);
    const query = `/v1/swap-requests/recovery?inputAllocation=${recoveredInput}`;
    expect((await app.request(subject, 'GET', `${query}&leg=input`)).statusCode).toBe(409);
    const path = `${query}&leg=output`;
    expect((await app.request('swap-other-owner', 'GET', path)).statusCode).toBe(404);
    expect((await app.request('operator', 'GET', path)).statusCode).toBe(404);
    history.mockRejectedValue(new Error('History unavailable')).mockClear();
    const toLeg = (leg: string, changes: object) => ({ inputAllocation: recoveredInput, leg, ...changes });
    const statusPath = `/v1/swap-requests/recovery/status?inputAllocation=${recoveredInput}&leg=`;
    const legStatus = async (leg: string) => (await app.request(subject, 'GET', statusPath + leg)).json<unknown>();
    expect(await legStatus('input')).toEqual(toLeg('input', { allocationCid: recoveredInput, outcome: 'confirmed' }));
    expect(history).not.toHaveBeenCalled();
    expect(await legStatus('output')).toEqual(toLeg('output', { allocationCid: 'second-output', outcome: 'pending' }));
    const unavailable = await app.request('swap-other-owner', 'GET', path);
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toMatchObject({ detail: 'Swap history unavailable. Cannot verify this allocation.' });
    const { reportedAtMs, ...recovery } = (await app.request(subject, 'GET', path)).json<SwapRecovery>();
    expect(Number.isSafeInteger(reportedAtMs)).toBe(true);
    const disclosedContract = { contractId: 'second-output', templateId, createdEventBlob: 'second-output-blob' };
    const allocationInterfaceId = venueTemplates.allocation.id;
    expect(recovery).toEqual(toLeg('output', { synchronizerId: 'sync', allocationInterfaceId, disclosedContract }));
    expect(lookup).toHaveBeenCalledOnce();
    const unexpired = { terms: JSON.stringify({ ...terms, settlementDeadline: toDeadline(300000) }) };
    await app.db.updateTable('swap_requests').set(unexpired).where('input_allocation', '=', recoveredInput).execute();
    expect((await app.request(subject, 'GET', path)).statusCode).toBe(409);
  });
});
