import { describe, expect, it, vi } from 'vitest';
import { createDexClient } from '../../client.js';
import { DexClientError } from '../../errors.js';
import {
  CREATED_PROPOSAL,
  PENDING_PROPOSAL,
  POOL_DETAIL,
  POOL_TERMS,
  clientWith,
  jsonResponse,
  recordFetch,
} from '../../test-support.js';
import type { CreatePoolProposal } from '../../types/pool.js';

const PROPOSAL_ID = 'a7c9e1f3-0000-4000-8000-00000000000b';
const BASE = 'https://venue.example.com';

const PROPOSED: CreatePoolProposal = {
  name: 'USDC / EURC',
  baseInstrumentId: POOL_TERMS.baseInstrumentId,
  quoteInstrumentId: POOL_TERMS.quoteInstrumentId,
  feeBps: '30',
};

describe('the pool proposal queue', () => {
  it('reads every proposal from one route, newest first as the venue sent them', async () => {
    const { client, calls } = clientWith([CREATED_PROPOSAL, PENDING_PROPOSAL]);

    const list = await client.admin.listPoolProposals();

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/pool-proposals`);
    expect(calls[0]?.body).toBeUndefined();
    expect(list).toEqual([CREATED_PROPOSAL, PENDING_PROPOSAL]);
  });

  it('reads one proposal by its own identifier, encoded', async () => {
    const { client, calls } = clientWith(PENDING_PROPOSAL);

    await client.admin.getPoolProposal('a b/c');

    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/pool-proposals/a%20b%2Fc`);
  });

  it('asks for what a proposal is built against, from the static route', async () => {
    const options = {
      factoryId: '00factory0001',
      dvv: 'dvv::1220dvv',
      venueOperator: 'venue-operator::1220beef',
      instruments: [
        { admin: 'issuer-usdc::1220usdc', id: 'USDC', symbol: 'USDC', decimals: 6 },
        { admin: 'issuer-eurc::1220eurc', id: 'EURC', symbol: 'EURC', decimals: 6 },
      ],
    };
    const { client, calls } = clientWith(options);

    await expect(client.admin.poolCreationOptions()).resolves.toEqual(options);
    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/pool-proposals/options`);
  });

  it('sends the proposal as it was given, and nothing the venue assigns', async () => {
    const { client, calls } = clientWith(PENDING_PROPOSAL, 202);

    const created = await client.admin.createPoolProposal(PROPOSED);

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/pool-proposals`);
    expect(JSON.parse(calls[0]!.body!)).toEqual(PROPOSED);
    // The client sends the fee as text and omits server-assigned pool fields.
    expect(JSON.parse(calls[0]!.body!).feeBps).toBe('30');
    expect(calls[0]!.body).not.toMatch(
      /"(dvv|factoryId|proposedBy|actAs|baseReserve|lpTokenSupply|lpTokenId|initialRatio)"/,
    );
    expect(created).toEqual(PENDING_PROPOSAL);
  });

  it('withdraws with an empty body, at the proposal’s own route', async () => {
    const { client, calls } = clientWith({ ...PENDING_PROPOSAL, status: 'WITHDRAWN' }, 202);

    const withdrawn = await client.admin.withdrawPoolProposal(PROPOSAL_ID);

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${BASE}/v1/admin/pool-proposals/${PROPOSAL_ID}/withdraw`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({});
    expect(withdrawn.status).toBe('WITHDRAWN');
  });

  it('carries a failure the venue reports, without reading it as an outcome', async () => {
    const failed = { ...PENDING_PROPOSAL, status: 'FAILED', error: 'DUPLICATE_KEY' };
    const { client } = clientWith([failed]);

    const [first] = await client.admin.listPoolProposals();

    expect(first?.status).toBe('FAILED');
    expect(first?.error).toBe('DUPLICATE_KEY');
    expect(first?.poolId).toBeNull();
  });
});

describe('the pools an operator sees', () => {
  it('asks for the LP factories a DVV acceptance can choose, from the static route', async () => {
    const options = {
      allocationFactories: [{ contractId: '00allocation0001', templateId: 'registry:Rules:AllocationRules' }],
      settlementFactories: [{ contractId: '00settlement0001', templateId: 'registry:Rules:SettlementRules' }],
    };
    const { client, calls } = clientWith(options);

    await expect(client.governance.poolProposalOptions()).resolves.toEqual(options);
    expect(calls[0]?.url).toBe(`${BASE}/v1/governance/pool-proposals/options`);
  });

  it('lets DVV review and decide proposals, preserving the exact initial price and pending outcome', async () => {
    const recorder = recordFetch((call) => jsonResponse(call.method === 'GET' ? 200 : 202,
      call.method === 'GET' ? [PENDING_PROPOSAL] : PENDING_PROPOSAL));
    const client = createDexClient({ baseUrl: BASE, getAccessToken: () => 'token', fetchImpl: recorder.fetchImpl });
    const ratio = '9999999999999999999999999999.1234567890';
    const accept = {
      action: 'accept',
      initialRatio: ratio,
      lpAllocationFactory: '00allocation0001',
      lpSettlementFactory: '00settlement0001',
    } as const;
    const controller = new AbortController();

    await expect(client.governance.listPoolProposals({ signal: controller.signal })).resolves.toEqual([PENDING_PROPOSAL]);
    await expect(client.governance.decidePoolProposal('a b/c', accept)).resolves.toEqual(PENDING_PROPOSAL);
    await client.governance.decidePoolProposal(PROPOSAL_ID, { action: 'reject' });

    expect(recorder.calls.map((call) => [call.method, call.url, call.body ? JSON.parse(call.body) : undefined])).toEqual([
      ['GET', `${BASE}/v1/governance/pool-proposals`, undefined],
      ['POST', `${BASE}/v1/governance/pool-proposals/a%20b%2Fc/decide`, accept],
      ['POST', `${BASE}/v1/governance/pool-proposals/${PROPOSAL_ID}/decide`, { action: 'reject' }],
    ]);
    expect(recorder.calls[0]?.signal).toBe(controller.signal);
  });

  it('reads the venue’s own pools, pauses one by its id, and hands that pool to a successor', async () => {
    const pausedAt = '2026-10-03T12:00:00Z';
    const recorder = recordFetch((call) =>
      call.method === 'POST'
        ? new Response(null, { status: 204 })
        : jsonResponse(200, call.method === 'PUT' ? { ...POOL_DETAIL, paused: true, pausedAt } : [POOL_DETAIL]),
    );
    const client = createDexClient({ baseUrl: BASE, getAccessToken: () => 'token', fetchImpl: recorder.fetchImpl });

    const pools = await client.admin.listPools();
    const paused = await client.admin.setPoolPaused('a b/c', true);
    await client.admin.setPoolPaused('a b/c', false);
    await client.governance.status();
    await expect(client.governance.propose('00pool0001', 'operator-b::1220b')).resolves.toBeUndefined();
    await client.governance.decide('00pool0001', 'accept');
    await client.governance.approveAccess('00pool0001', 'alice::1220a');

    const [read, pause, resume, status, ...handover] = recorder.calls;
    expect(status?.url).toBe(`${BASE}/v1/governance`);
    // Each governance command identifies the pool it affects.
    expect(handover.map((call) => [call.method, call.url, JSON.parse(call.body!)])).toEqual([
      ['POST', `${BASE}/v1/governance/propose`, { poolId: '00pool0001', successor: 'operator-b::1220b' }],
      ['POST', `${BASE}/v1/governance/decide`, { poolId: '00pool0001', action: 'accept' }],
      ['POST', `${BASE}/v1/governance/access`, { poolId: '00pool0001', trader: 'alice::1220a' }],
    ]);
    expect(read?.url).toBe(`${BASE}/v1/admin/pools`);
    expect(pools[0]?.configId).toBe('00config0001');
    expect(pools[0]?.stateId).toBe('00state0001');
    expect(pools[0]?.settings.baseAccount.provider).toBeNull();
    expect(pools[0]).toMatchObject({ paused: false, pausedAt: null });
    // The request carries only the pause flag; the backend records the timestamp.
    for (const [call, flag] of [[pause, true], [resume, false]] as const) {
      expect(call?.method).toBe('PUT');
      expect(call?.url).toBe(`${BASE}/v1/admin/pools/a%20b%2Fc/pause`);
      expect(JSON.parse(call!.body!)).toEqual({ paused: flag });
    }
    expect(paused).toMatchObject({ paused: true, pausedAt });
  });

  it('reads one pool from the route any caller may use', async () => {
    const { client, calls } = clientWith(POOL_DETAIL);

    await client.pools.get('00pool0001');

    expect(calls[0]?.url).toBe(`${BASE}/v1/pools/00pool0001`);
  });

  it('leaves the catalogue route alone, and carries each pool’s pause', async () => {
    const summary = {
      poolId: '00pool0001',
      name: 'USDC / EURC',
      paused: true,
      pausedAt: '2026-10-03T12:00:00Z',
    };
    const { client, calls } = clientWith([summary]);

    await expect(client.pools.list()).resolves.toEqual([summary]);
    expect(calls[0]?.url).toBe(`${BASE}/v1/pools`);
  });
});

describe('what the venue refuses', () => {
  it('reports a duplicate pair as a conflict, with the venue’s own detail', async () => {
    const { client } = clientWith(
      {
        type: 'about:blank',
        title: 'Conflict',
        status: 409,
        detail: 'A pool for USDC/EURC already exists',
      },
      409,
      'application/problem+json',
    );

    const error = (await client.admin
      .createPoolProposal(PROPOSED)
      .catch((cause: unknown) => cause)) as DexClientError;

    expect(error).toBeInstanceOf(DexClientError);
    expect(error.kind).toBe('http');
    expect(error.status).toBe(409);
    expect(error.problem?.detail).toBe('A pool for USDC/EURC already exists');
  });

  it('rejects a JSON string in place of a proposal', async () => {
    const { client } = clientWith('not a proposal');

    await expect(client.admin.getPoolProposal(PROPOSAL_ID)).rejects.toMatchObject({
      kind: 'response',
    });
  });
});

describe('cancellation', () => {
  it('carries the caller’s signal, and never sends an already aborted read', async () => {
    const { client, calls } = clientWith([PENDING_PROPOSAL]);
    const controller = new AbortController();

    await client.admin.listPoolProposals({ signal: controller.signal });
    expect(calls[0]?.signal).toBe(controller.signal);

    controller.abort();
    await expect(
      client.admin.listPoolProposals({ signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toHaveLength(1);
  });

  it('stops a write the caller gave up on', async () => {
    const controller = new AbortController();
    const recorder = recordFetch(() => {
      controller.abort();
      return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    });
    const client = createDexClient({
      baseUrl: BASE,
      getAccessToken: () => 'token',
      fetchImpl: recorder.fetchImpl,
    });

    await expect(
      client.admin.createPoolProposal(PROPOSED, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('asks for a token immediately before each call, and never caches one', async () => {
    const getAccessToken = vi.fn(() => 'token');
    const recorder = recordFetch(() => jsonResponse(200, [PENDING_PROPOSAL]));
    const client = createDexClient({ baseUrl: BASE, getAccessToken, fetchImpl: recorder.fetchImpl });

    await client.admin.listPoolProposals();
    await client.admin.listPools();

    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(recorder.calls[0]?.headers['authorization']).toBe('Bearer token');
  });
});
