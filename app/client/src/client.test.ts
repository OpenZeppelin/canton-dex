import { describe, expect, it, vi } from 'vitest';
import { createDexClient } from '@canton-dex/client';
import { jsonResponse, recordFetch } from './test-support.js';

describe('public package ledger version', () => {
  it('lets the caller retry a failed public read without consulting auth', async () => {
    const getAccessToken = vi.fn(() => { throw new Error('No session'); });
    let attempt = 0;
    const { calls, fetchImpl } = recordFetch(() => ++attempt === 1
      ? jsonResponse(503, { detail: 'Ledger unavailable' })
      : jsonResponse(200, { version: '3.7.1' }));
    const client = createDexClient({ baseUrl: '/api/', getAccessToken, fetchImpl });

    await expect(client.getLedgerVersion()).rejects.toMatchObject({ kind: 'http', status: 503 });
    expect(calls).toHaveLength(1);
    await expect(client.getLedgerVersion()).resolves.toEqual({ version: '3.7.1' });
    expect(calls).toHaveLength(2);
    expect(getAccessToken).not.toHaveBeenCalled();
    for (const call of calls) {
      expect(call.url).toBe('/api/v1/ledger/version');
      expect(call.headers['authorization']).toBeUndefined();
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each([{}, { version: '   ' }, { version: 37 }])('rejects an invalid version: %j', async (body) => {
    const { fetchImpl } = recordFetch(() => jsonResponse(200, body));
    const client = createDexClient({ baseUrl: '', fetchImpl });
    await expect(client.getLedgerVersion()).rejects.toThrow('DEX API returned an invalid ledger version');
  });
});

it('keeps refreshed trader tokens and operator credentials attached to their concurrent requests', async () => {
  let resolveFirst!: (token: string) => void;
  let resolveSecond!: (token: string) => void;
  const firstToken = new Promise<string>((resolve) => { resolveFirst = resolve; });
  const secondToken = new Promise<string>((resolve) => { resolveSecond = resolve; });
  const getTraderToken = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(firstToken).mockReturnValueOnce(secondToken).mockResolvedValue('latest');
  const { calls, fetchImpl } = recordFetch(({ url, headers }) => jsonResponse(200, { url, auth: headers['authorization'] }));
  const trader = createDexClient({ baseUrl: '/trader', getAccessToken: getTraderToken, fetchImpl });
  const operator = createDexClient({ baseUrl: '/operator', getAccessToken: () => 'operator', fetchImpl });
  const sent = (url: string, token: string) => ({ url, auth: `Bearer ${token}` });

  const first = trader.me();
  const second = trader.me();
  expect(calls).toHaveLength(0);
  await expect(operator.me()).resolves.toEqual(sent('/operator/v1/me', 'operator'));
  resolveSecond('refreshed');
  await expect(second).resolves.toEqual(sent('/trader/v1/me', 'refreshed'));
  resolveFirst('original');
  await expect(first).resolves.toEqual(sent('/trader/v1/me', 'original'));
  await expect(trader.me()).resolves.toEqual(sent('/trader/v1/me', 'latest'));
  expect(getTraderToken).toHaveBeenCalledTimes(3);
  expect(calls).toHaveLength(4);
});
