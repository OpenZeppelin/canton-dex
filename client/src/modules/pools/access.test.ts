import { describe, expect, it } from 'vitest';
import { createDexClient } from '../../client.js';
import { jsonResponse, recordFetch } from '../../test-support.js';
import type { PoolAccessRequest, PoolAccessStatus, PoolSummary } from '../../types/pool.js';

const REQUEST: PoolAccessRequest = {
  id: 'request-1',
  poolId: 'pool-btc-usdc',
  trader: 'alice::1220alice',
  displayName: 'Alice',
  status: 'PENDING',
  createdAt: '2026-10-07T12:00:00Z',
  updatedAt: '2026-10-07T12:00:00Z',
};

function clientWith(body: unknown, token: string | null = 'trader-token') {
  const recorder = recordFetch(() => jsonResponse(200, body));
  const client = createDexClient({
    baseUrl: '/api',
    getAccessToken: () => token,
    fetchImpl: recorder.fetchImpl,
  });
  return { client, calls: recorder.calls };
}

describe('pool access', () => {
  it('reads authoritative catalogue instruments in one request independently of an editable name', async () => {
    const catalogue: PoolSummary[] = [
      {
        poolId: 'pool',
        name: 'Main market',
        paused: false,
        pausedAt: null,
        instrumentPair: {
          baseInstrumentId: { admin: 'btc-issuer', id: 'BTC' },
          quoteInstrumentId: { admin: 'usdc-issuer', id: 'USDC' },
        },
      },
    ];
    const { client, calls } = clientWith(catalogue);
    await expect(client.pools.list()).resolves.toEqual(catalogue);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', url: '/api/v1/pools' });
  });

  it.each([null, undefined])(
    'preserves a missing catalogue instrument pair (%s) without reconstructing it',
    async (instrumentPair) => {
      const catalogue: PoolSummary[] = [
        { poolId: 'pool', name: 'BTC / USDC', paused: false, pausedAt: null, instrumentPair },
      ];
      const { client } = clientWith(catalogue);
      await expect(client.pools.list()).resolves.toEqual(catalogue);
    },
  );

  it('reads current grants independently of pending requests', async () => {
    const access: PoolAccessStatus[] = [
      { poolId: REQUEST.poolId, hasAccess: false, request: REQUEST },
      { poolId: 'pool-eth-usdc', hasAccess: true, request: null },
    ];
    const { client, calls } = clientWith(access);
    const controller = new AbortController();

    await expect(client.pools.access({ signal: controller.signal })).resolves.toEqual(access);
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/pool-access',
      body: undefined,
      headers: { authorization: 'Bearer trader-token' },
      signal: controller.signal,
    });
  });

  it('requests access without supplying a trader identity or granting itself access', async () => {
    const { client, calls } = clientWith(REQUEST);

    await expect(client.pools.requestAccess('pool a/b')).resolves.toEqual(REQUEST);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: '/api/v1/pools/pool%20a%2Fb/access-requests',
      body: '{}',
      headers: { authorization: 'Bearer trader-token', 'content-type': 'application/json' },
    });
  });

  it('requires a signed-in caller before sending a request', async () => {
    const { client, calls } = clientWith(REQUEST, null);

    await expect(client.pools.requestAccess(REQUEST.poolId)).rejects.toMatchObject({
      kind: 'authentication',
    });
    expect(calls).toHaveLength(0);
  });

  it('reads the operator queue and preserves decisions still awaiting ledger confirmation', async () => {
    const approving: PoolAccessRequest = { ...REQUEST, status: 'APPROVING' };
    const recorder = recordFetch((call) =>
      jsonResponse(call.method === 'GET' ? 200 : 202, call.method === 'GET' ? [REQUEST] : approving),
    );
    const client = createDexClient({
      baseUrl: '/api',
      getAccessToken: () => 'operator-token',
      fetchImpl: recorder.fetchImpl,
    });
    const controller = new AbortController();

    await expect(client.governance.listAccessRequests({ signal: controller.signal })).resolves.toEqual([REQUEST]);
    await expect(client.governance.decideAccessRequest('request a/b', 'approve')).resolves.toEqual(approving);

    expect(recorder.calls[0]).toMatchObject({
      method: 'GET',
      url: '/api/v1/admin/pool-access-requests',
      body: undefined,
      signal: controller.signal,
    });
    expect(recorder.calls[1]).toMatchObject({
      method: 'POST',
      url: '/api/v1/admin/pool-access-requests/request%20a%2Fb/decision',
      body: '{"action":"approve"}',
      headers: { authorization: 'Bearer operator-token' },
    });
  });

  it('sends a rejection and returns the persisted outcome', async () => {
    const rejected: PoolAccessRequest = { ...REQUEST, status: 'REJECTED' };
    const { client, calls } = clientWith(rejected, 'operator-token');

    await expect(client.governance.decideAccessRequest(REQUEST.id, 'reject')).resolves.toEqual(rejected);
    expect(calls[0]?.body).toBe('{"action":"reject"}');
  });

  it('does not accept an empty decision response as a confirmed approval', async () => {
    const { client } = clientWith(null, 'operator-token');

    await expect(client.governance.decideAccessRequest(REQUEST.id, 'approve')).rejects.toMatchObject({
      kind: 'response',
    });
  });
});
