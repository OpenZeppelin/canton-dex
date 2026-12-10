import type { SwapSnapshot } from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';
import { ledgerTimeToleranceMs, signingWindowMs } from '../../../src/canton/helpers.js';
import { maximumTtlMissingMessage } from '../../../src/swaps/swap-ledger.js';
import { depositPoolId, mockDepositVenue, stateCid } from '../../deposit-fixture.js';
import { createCantonError, createFakeLedger } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';
import { hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const path = `/v1/swaps/snapshot?poolId=${depositPoolId}`;

describe.skipIf(!hasDatabase)('the trader’s swap snapshot', () => {
  const { request, registerSigner, requestAnonymously } = useOnboardingApp();

  it.each([
    ['an anonymous caller', 401, () => requestAnonymously('GET', path)],
    ['the operator', 403, () => request('operator', 'GET', path)],
    [
      'a trader without a grant to the pool',
      403,
      async () => {
        await registerSigner('swap-other-trader');
        return request('swap-other-trader', 'GET', path);
      },
    ],
  ] as const)('answers %s with %i before reading either registry', async (_label, status, send) => {
    const { lookup } = mockDepositVenue('another-party');
    expect((await send()).statusCode).toBe(status);
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each(['amount=10', 'toleranceBps=50'])('rejects a snapshot request containing %s', async (parameter) => {
    const subject = toSubject('swap-params', parameter);
    expect((await request(subject, 'GET', `${path}&${parameter}`)).statusCode).toBe(400);
  });

  it.each([
    ['missing factory', undefined],
    ['missing TTL', { config: {} }],
    ['malformed TTL', { config: { maxTTL: { microseconds: '1day' } } }],
  ] as const)('returns a conflict for a %s', async (label, createArgument) => {
    const subject = toSubject('swap', label.toLowerCase());
    const { partyId } = await registerSigner(subject);
    const { lookup } = mockDepositVenue(partyId);
    if (createArgument)
      lookup.mockResolvedValue({ created: { createdEvent: { contractId: 'rules', createArgument } } });
    else lookup.mockRejectedValue(createCantonError({ code: 'CONTRACT_EVENTS_NOT_FOUND' }));
    const result = await request(subject, 'GET', path);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ detail: maximumTtlMissingMessage });
  });

  it('propagates a registry transport failure', async () => {
    const subject = 'swap-transport';
    const { partyId } = await registerSigner(subject);
    mockDepositVenue(partyId).lookup.mockRejectedValue(new Error('Lost connection'));
    expect((await request(subject, 'GET', path)).statusCode).toBe(500);
  });

  it('serves current state and fee and takes the shorter allocation TTL across both legs', async () => {
    const subject = 'swap-snapshot';
    const { partyId } = await registerSigner(subject);
    const { config, lookup } = mockDepositVenue(partyId);
    const registry = (ttlMs: number, contractId: string) => ({
      created: {
        createdEvent: {
          contractId,
          createArgument: { config: { maxTTL: { microseconds: String(ttlMs * 1000) } } },
        },
      },
    });
    const baseTtlMs = 600_000;
    let quoteTtlMs = 480_000;
    const { api } = createFakeLedger({
      'POST /v2/events/events-by-contract-id': ({ body }: { body: { contractId: string } }) =>
        registry(body.contractId === 'rules' ? baseTtlMs : quoteTtlMs, body.contractId),
    });
    lookup.mockImplementation(api.post);
    const requestedAtMs = Date.now();
    const first = await request(subject, 'GET', path);
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.json<SwapSnapshot>()).toEqual({
      poolId: depositPoolId,
      stateCid,
      disclosedState: {
        templateId: venueTemplates.state.id,
        contractId: stateCid,
        createdEventBlob: `${stateCid}-blob`,
      },
      baseReserve: '100',
      quoteReserve: '300',
      baseDecimals: 6,
      quoteDecimals: 6,
      feeBps: 30,
      minDeadlineMs: signingWindowMs + ledgerTimeToleranceMs,
      maxDeadlineMs: baseTtlMs - ledgerTimeToleranceMs,
      reportedAtMs: expect.any(Number) as number,
    });
    expect(first.json<SwapSnapshot>().reportedAtMs).toBeGreaterThanOrEqual(requestedAtMs);
    expect(first.json<SwapSnapshot>().reportedAtMs).toBeLessThanOrEqual(Date.now());
    expect(lookup).toHaveBeenCalledOnce();
    config.value.feeBps = '50.0';
    config.value.factories = { base: { allocationFactory: 'rules' }, quote: { allocationFactory: 'other' } };
    expect((await request(subject, 'GET', path)).json<SwapSnapshot>()).toMatchObject({
      feeBps: 50,
      maxDeadlineMs: quoteTtlMs - ledgerTimeToleranceMs,
    });
    quoteTtlMs = ledgerTimeToleranceMs;
    expect((await request(subject, 'GET', path)).statusCode).toBe(409);
  });
});
